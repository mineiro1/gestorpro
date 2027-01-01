import React, { useState, useEffect } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { supabase, secondarySupabase } from '../lib/supabase';
import { History, Plus, X, Download, Users, Search, Loader2, MapPin, Droplets } from 'lucide-react';
import { openMap } from '../lib/maps';
import { normalizePhoneNumber } from '../lib/whatsapp';
import {
  buildFormattedAddressLine,
  CepLookupResult,
  ClientFiscalAddress,
  formatCepInput,
  formatCpfCnpjInput,
  getClientFiscalProfile,
  listClientPoolPreferences,
  lookupCep,
  saveClientFiscalProfile,
  saveClientPoolPreference,
  searchCepByStreet,
} from '../lib/nfseApi';
import { toast } from '../lib/feedbackBus';
import { parseMultiPoolVisit } from '../lib/multiPoolReport';

const DAYS_OF_WEEK = ['Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

export default function ClientForm() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { userProfile, isAdmin, isManager } = useAuth();
  
  const [formData, setFormData] = useState({
    name: '',
    cpfCnpj: '',
    email: '',
    phone: '',
    localPhone: '',
    address: '',
    monthlyFee: '',
    dueDate: '',
    visitDays: [] as string[],
    extraVisits: [] as string[],
    employeeId: '',
    poolCount: 1,
  });
  const [fiscalAddress, setFiscalAddress] = useState<ClientFiscalAddress>({
    cep: '',
    codigoMunicipioIbge: '',
    logradouro: '',
    numero: '',
    complemento: '',
    bairro: '',
    cidade: '',
    uf: '',
  });
  const [lookingUpCep, setLookingUpCep] = useState(false);
  const [searchingStreet, setSearchingStreet] = useState(false);
  const [streetResults, setStreetResults] = useState<CepLookupResult[]>([]);
  const [chlorineFree, setChlorineFree] = useState(false);
  const [loading, setLoading] = useState(false);
  const [fetching, setFetching] = useState(!!id);
  const [error, setError] = useState('');
  const [employees, setEmployees] = useState<any[]>([]);

  // Visit History State
  const [visits, setVisits] = useState<any[]>([]);
  const [newVisitNotes, setNewVisitNotes] = useState('');
  const [addingVisit, setAddingVisit] = useState(false);
  const [fullscreenImage, setFullscreenImage] = useState<string | null>(null);
  const [extraVisitInput, setExtraVisitInput] = useState('');

  useEffect(() => {
    if (id) {
      const fetchClient = async () => {
        try {
          const { data, error } = await supabase.from('clients').select('*').eq('id', id).single();
          if (error) throw error;
          if (data) {
            setFormData({
              name: data.name || '',
              cpfCnpj: formatCpfCnpjInput(data.cpf_cnpj || data.cpfCnpj || ''),
              email: data.email || '',
              phone: data.phone || '',
              localPhone: data.local_phone || '',
              address: data.address || '',
              monthlyFee: data.monthly_price?.toString() || data.monthlyFee?.toString() || '',
              dueDate: data.due_date?.toString() || data.dueDate?.toString() || '',
              visitDays: data.visit_days || data.visitDays || [],
              extraVisits: data.extra_visits || data.extraVisits || [],
              employeeId: data.employee_id || data.employeeId || '',
              poolCount: data.pool_count || data.poolCount || 1,
            });
            setFiscalAddress((prev) => ({
              ...prev,
              cep: data.zip ? formatCepInput(data.zip) : prev.cep,
              cidade: data.city || prev.cidade,
              uf: data.state || prev.uf,
            }));

            // Load structured NFS-e fiscal address (logradouro, numero, bairro, IBGE cMun)
            getClientFiscalProfile(id)
              .then((profile) => {
                if (!profile) return;
                if (profile.address) {
                  setFiscalAddress({
                    cep: profile.address.cep ? formatCepInput(profile.address.cep) : '',
                    codigoMunicipioIbge: profile.address.codigoMunicipioIbge || '',
                    logradouro: profile.address.logradouro || '',
                    numero: profile.address.numero || '',
                    complemento: profile.address.complemento || '',
                    bairro: profile.address.bairro || '',
                    cidade: profile.address.cidade || data.city || '',
                    uf: profile.address.uf || data.state || '',
                  });
                }
                if (profile.email && !data.email) {
                  setFormData((prev) => ({ ...prev, email: profile.email || '' }));
                }
              })
              .catch(() => {
                // Optional fiscal profile may not exist yet for legacy clients
              });

            // Load pool treatment preference (e.g. chlorine-free pool)
            listClientPoolPreferences(id)
              .then((prefs) => {
                setChlorineFree(Boolean(prefs[id]?.chlorineFree));
              })
              .catch(() => {});
          }
        } catch (error) {
          console.error(error);
        } finally {
          setFetching(false);
        }
      };
      fetchClient();

      if (userProfile) {
        const adminId = isAdmin ? userProfile.uid : userProfile.adminId;
        
        const fetchVisits = async () => {
          const { data, error } = await supabase
            .from('visits')
            .select('*')
            .eq('client_id', id)
            .eq('admin_id', adminId)
            .order('date', { ascending: false });
          if(data) setVisits(data);
        };
        fetchVisits();

        const channel = supabase.channel('client_visits')
          .on('postgres_changes', { event: '*', schema: 'public', table: 'visits', filter: `client_id=eq.${id}` }, fetchVisits)
          .subscribe();

        return () => {
          supabase.removeChannel(channel);
        };
      }
    }
  }, [id, userProfile, isAdmin]);

  useEffect(() => {
    if ((isAdmin || isManager) && userProfile) {
      const fetchEmployees = async () => {
        try {
          const adminId = isAdmin ? userProfile.uid : userProfile.adminId;
          const { data, error } = await supabase
            .from('users')
            .select('*')
            .eq('admin_id', adminId)
            .in('role', ['employee', 'manager']);
            
          if (error) throw error;
          if (data) setEmployees(data);
        } catch (err) {
          console.error("Erro ao buscar funcionários", err);
        }
      };
      fetchEmployees();
    }
  }, [isAdmin, isManager, userProfile]);

  const handleDayToggle = (day: string) => {
    setFormData(prev => ({
      ...prev,
      visitDays: prev.visitDays.includes(day)
        ? prev.visitDays.filter(d => d !== day)
        : [...prev.visitDays, day]
    }));
  };

  const syncMapAddress = (nextFiscal: ClientFiscalAddress) => {
    const composed = buildFormattedAddressLine(nextFiscal);
    if (composed) {
      setFormData((f) => ({ ...f, address: composed }));
    }
  };

  const updateFiscalAddressField = (field: keyof ClientFiscalAddress, value: string) => {
    setFiscalAddress((prev) => {
      const next: ClientFiscalAddress = {
        ...prev,
        [field]:
          field === 'cep'
            ? formatCepInput(value)
            : field === 'uf'
            ? value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2)
            : field === 'codigoMunicipioIbge'
            ? value.replace(/\D/g, '').slice(0, 7)
            : value,
      };
      syncMapAddress(next);
      return next;
    });
  };

  const applyCepResult = (result: CepLookupResult) => {
    setStreetResults([]);
    setFiscalAddress((prev) => {
      const next: ClientFiscalAddress = {
        ...prev,
        cep: formatCepInput(result.cep),
        codigoMunicipioIbge: result.codigoMunicipioIbge || prev.codigoMunicipioIbge,
        logradouro: result.logradouro || prev.logradouro,
        complemento: result.complemento || prev.complemento,
        bairro: result.bairro || prev.bairro,
        cidade: result.cidade || prev.cidade,
        uf: result.uf || prev.uf,
      };
      syncMapAddress(next);
      return next;
    });
  };

  const handleCepLookup = async (rawCep?: string) => {
    const cepDigits = (rawCep ?? fiscalAddress.cep).replace(/\D/g, '');
    if (cepDigits.length !== 8) {
      toast.warning('Digite um CEP válido com 8 dígitos para buscar o endereço.');
      return;
    }
    setLookingUpCep(true);
    try {
      const result = await lookupCep(cepDigits);
      applyCepResult(result);
      toast.success(
        `CEP localizado: ${result.logradouro || result.cidade} (${result.bairro ? `${result.bairro} · ` : ''}${result.cidade}/${result.uf}).`
      );
    } catch (err: any) {
      toast.error(err?.message || 'CEP não encontrado.');
    } finally {
      setLookingUpCep(false);
    }
  };

  const handleSearchStreetCep = async () => {
    const streetQuery = fiscalAddress.logradouro.trim();
    if (streetQuery.length < 3) {
      toast.warning('Digite pelo menos 3 letras no campo Logradouro para buscar o CEP correto da rua.');
      return;
    }
    setSearchingStreet(true);
    setStreetResults([]);
    try {
      const results = await searchCepByStreet(
        streetQuery,
        fiscalAddress.cidade.trim() || 'Campo Grande',
        fiscalAddress.uf.trim() || 'MS'
      );
      if (results.length === 0) {
        toast.warning('Nenhuma rua encontrada com esse termo. Tente digitar apenas o nome principal da rua (sem "Rua" ou número).');
      } else if (results.length === 1) {
        applyCepResult(results[0]);
        toast.success(`CEP encontrado: ${formatCepInput(results[0].cep)} — ${results[0].logradouro}, ${results[0].bairro}.`);
      } else {
        setStreetResults(results);
      }
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao buscar CEP pelo nome da rua.');
    } finally {
      setSearchingStreet(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userProfile) return;
    setLoading(true);

    const cleanCepDigits = fiscalAddress.cep.replace(/\D/g, '').slice(0, 8);
    const composedAddress = buildFormattedAddressLine(fiscalAddress);
    const finalAddressLine = formData.address.trim() || composedAddress;

    const clientData = {
      name: formData.name,
      cpf_cnpj: formData.cpfCnpj.trim(),
      email: formData.email.trim() || null,
      phone: normalizePhoneNumber(formData.phone),
      local_phone: normalizePhoneNumber(formData.localPhone),
      address: finalAddressLine,
      zip: cleanCepDigits || null,
      city: fiscalAddress.cidade.trim() || null,
      state: fiscalAddress.uf.trim().toUpperCase() || null,
      monthly_price: parseFloat(formData.monthlyFee) || 0,
      due_date: formData.dueDate, // Now a string YYYY-MM-DD
      base_due_day: parseInt(formData.dueDate.split('-')[2], 10) || 1, // Extract day
      visit_days: formData.visitDays,
      extra_visits: formData.extraVisits,
      employee_id: formData.employeeId || null,
      pool_count: formData.poolCount,
    };

    const hasAnyFiscalAddressData = Boolean(
      cleanCepDigits ||
        fiscalAddress.logradouro.trim() ||
        fiscalAddress.numero.trim() ||
        fiscalAddress.bairro.trim() ||
        fiscalAddress.cidade.trim()
    );

    const persistFiscalProfileBestEffort = async (clientIdToSave: string) => {
      if (hasAnyFiscalAddressData || formData.email.trim() || formData.cpfCnpj.trim()) {
        try {
          await saveClientFiscalProfile(clientIdToSave, {
            cpfCnpj: formData.cpfCnpj.trim() || undefined,
            email: formData.email.trim() || undefined,
            address: hasAnyFiscalAddressData
              ? {
                  ...fiscalAddress,
                  cep: cleanCepDigits,
                }
              : null,
            syncFormattedAddress: false,
          });
        } catch (profileErr) {
          console.warn('[ClientForm] Falha ao sincronizar perfil fiscal NFS-e:', profileErr);
        }
      }
      try {
        await saveClientPoolPreference(clientIdToSave, chlorineFree);
      } catch (poolPrefErr) {
        console.warn('[ClientForm] Falha ao salvar preferência de tratamento sem cloro:', poolPrefErr);
      }
    };

    try {
      if (id) {
        await supabase.from('clients').update(clientData).eq('id', id);
        await persistFiscalProfileBestEffort(id);
        
        if (formData.phone) {
          try {
            const cleanPhone = clientData.phone;
            if (cleanPhone.length >= 10) {
              const email = `${cleanPhone}@gestaopro.com`;
              let authDataToUse = null;
              
              const { data: authData, error: authErr } = await secondarySupabase.auth.signUp({
                email,
                password: cleanPhone
              });
              
              if (authErr) {
                if (authErr.message?.includes('already registered') || authErr.message?.includes('unique constraint')) {
                  const { data: signInData, error: signInErr } = await secondarySupabase.auth.signInWithPassword({
                    email,
                    password: cleanPhone
                  });
                  if (!signInErr && signInData?.user) {
                    authDataToUse = signInData.user;
                    await secondarySupabase.auth.signOut();
                  }
                }
              } else if (authData?.user) {
                authDataToUse = authData.user;
              }
              
              if (authDataToUse) {
                const editAdminId = isAdmin ? userProfile.uid : userProfile.adminId;
                await supabase.from('users').upsert({
                  id: authDataToUse.id,
                  email: email,
                  role: 'client',
                  name: formData.name,
                  phone: cleanPhone,
                  admin_id: editAdminId,
                  client_id: id
                });
              }
            }
          } catch (e) {
            console.error(e);
          }
        }
      } else {
        const adminId = isAdmin ? userProfile.uid : userProfile.adminId;
        
        const { data: newClientData, error: clientInsertErr } = await supabase.from('clients').insert({
          ...clientData,
          admin_id: adminId,
          employee_id: (isAdmin || isManager) ? (formData.employeeId || null) : userProfile.uid,
        }).select().single();
        
        if(clientInsertErr) throw clientInsertErr;

        if (newClientData?.id) {
          await persistFiscalProfileBestEffort(newClientData.id);
        }

        if (formData.phone && newClientData) {
          try {
            const cleanPhone = clientData.phone;
            if (cleanPhone.length >= 10) {
              const email = `${cleanPhone}@gestaopro.com`;
              let authDataToUse = null;

              const { data: authData, error: authErr } = await secondarySupabase.auth.signUp({
                email,
                password: cleanPhone
              });
              
              if (authErr) {
                if (authErr.message?.includes('already registered') || authErr.message?.includes('unique constraint')) {
                  const { data: signInData, error: signInErr } = await secondarySupabase.auth.signInWithPassword({
                    email,
                    password: cleanPhone
                  });
                  if (!signInErr && signInData?.user) {
                    authDataToUse = signInData.user;
                    await secondarySupabase.auth.signOut();
                  } else {
                    throw new Error('Este contato já foi registrado como cliente anteriormente (e possivelmente utilizou uma senha diferente).');
                  }
                } else if (authErr.message?.includes('Email logins are disabled')) {
                  throw new Error('Por favor, ative o provedor de E-mail no painel do Supabase: Authentication -> Providers -> Email -> Enable Email provider.');
                } else {
                  throw authErr;
                }
              } else {
                if (authData?.user) {
                  authDataToUse = authData.user;
                }
              }
              
              if (authDataToUse) {
                let retryCount = 0;
                let pgUpdateErr = null;
                
                while (retryCount < 3) {
                  const { data: updatedData, error } = await supabase.from('users').update({
                    role: 'client',
                    name: formData.name,
                    phone: cleanPhone,
                    admin_id: adminId,
                    client_id: newClientData.id
                  }).eq('id', authDataToUse.id).select();
                  
                  if (!error && updatedData && updatedData.length > 0) {
                    pgUpdateErr = null;
                    break;
                  }
                  pgUpdateErr = error || new Error('Row not found yet');
                  retryCount++;
                  await new Promise(r => setTimeout(r, 1000));
                }
                
                if (pgUpdateErr && retryCount >= 3) {
                   await supabase.from('users').upsert({
                      id: authDataToUse.id,
                      email: email,
                      role: 'client',
                      name: formData.name,
                      phone: cleanPhone,
                      admin_id: adminId,
                      client_id: newClientData.id
                   });
                }
              }
            }
          } catch(authErr) {
             console.error("Não foi possível criar login para o cliente", authErr);
          }
        }

        // Clear form if adding new
        setFormData({
          name: '',
          cpfCnpj: '',
          email: '',
          phone: '',
          localPhone: '',
          address: '',
          monthlyFee: '',
          dueDate: '',
          visitDays: [],
          extraVisits: [],
          employeeId: '',
          poolCount: 1,
        });
        setFiscalAddress({
          cep: '',
          codigoMunicipioIbge: '',
          logradouro: '',
          numero: '',
          complemento: '',
          bairro: '',
          cidade: '',
          uf: '',
        });
      }
      navigate('/clients');
    } catch (err: any) {
      console.error(err);
      let errorMsg = err.message || 'Erro ao salvar cliente';
      setError(errorMsg);
    } finally {
      setLoading(false);
    }
  };

  const handleAddVisit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!id || !userProfile || !newVisitNotes.trim()) return;
    setAddingVisit(true);
    
    let locationData = null;
    try {
      if (navigator.geolocation) {
        const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 5000 });
        });
        locationData = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      }
    } catch(err) {
      console.warn("Não foi possível obter a localização", err);
    }

    try {
      const adminId = isAdmin ? userProfile.uid : userProfile.adminId;
      const safeEmployeeId = userProfile?.uid || adminId || '698dfcdd-7c91-4df5-aaee-eae9e67f15ae';
      await supabase.from('visits').insert({
        admin_id: adminId,
        client_id: id,
        employee_id: safeEmployeeId,
        notes: newVisitNotes.trim(),
        location: locationData ? `${locationData.lat},${locationData.lng}` : null,
        status: 'realizada'
      });

      // Update client with lastVisitDate
      await supabase.from('clients').update({
        last_visit_date: new Date().toISOString()
      }).eq('id', id);

      setNewVisitNotes('');

      // Cleanup old visits (keep only the 3 most recent)
      try {
        const { data: visitsData, error: fetchErr } = await supabase
          .from('visits')
          .select('id, date')
          .eq('client_id', id)
          .eq('admin_id', adminId)
          .order('date', { ascending: false });
          
        if(!fetchErr && visitsData && visitsData.length > 3) {
          const toDelete = visitsData.slice(3).map((v: any) => v.id);
          if (toDelete && toDelete.length > 0) await supabase.from('chat_sessions').update({ visit_id: null }).in('visit_id', toDelete);
          await supabase.from('visits').delete().in('id', toDelete);
        }
      } catch (cleanupErr) {
        console.error("Erro ao limpar visitas antigas:", cleanupErr);
      }
    } catch (err) {
      console.error(err);
    } finally {
      setAddingVisit(false);
    }
  };

  if (fetching) return (
    <div className="flex items-center justify-center py-16">
      <div className="animate-spin rounded-full h-9 w-9 border-2 border-[#6B21A8] border-t-transparent"></div>
    </div>
  );

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      {/* Main Form Card */}
      <div className="bg-white rounded-2xl border border-[#E6E2F0] shadow-[0_1px_3px_rgba(46,11,92,0.05)] overflow-hidden">
        <div className="h-1.5 w-full bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED]" />

        <div className="p-5 sm:p-6 flex justify-between items-center border-b border-[#EFEBF7]">
          <div className="flex items-center gap-3.5">
            <div className="w-10 h-10 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shadow-xs shrink-0">
              <Users size={20} />
            </div>
            <div>
              <h1 className="text-xl font-extrabold text-[#1E1B2E] tracking-tight">
                {id ? 'Editar Cliente' : 'Novo Cliente'}
              </h1>
              <p className="text-xs sm:text-sm text-[#6B6782]">
                {id ? 'Atualize os dados cadastrais, contrato e dias de visita.' : 'Cadastre um novo cliente no sistema RS Piscinas.'}
              </p>
            </div>
          </div>
          <button
            onClick={() => navigate('/clients')}
            className="px-3.5 py-2 bg-white border border-[#D8D0E8] text-[#5B21B6] hover:bg-[#F5F0FF] rounded-lg text-sm font-semibold transition-colors cursor-pointer whitespace-nowrap"
          >
            Voltar
          </button>
        </div>

        <div className="p-5 sm:p-6">
          {error && (
            <div className="bg-red-50 border border-red-200 text-red-700 p-3.5 rounded-xl mb-6 text-sm font-medium">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-6">
            {/* Dados Gerais */}
            <div className="space-y-4">
              <div className="bg-[#EFEBF7] text-[#2E0B5C] font-bold text-sm px-4 py-2 rounded-lg">
                Dados Gerais e Contato
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="md:col-span-2">
                  <label className="block text-xs font-bold text-[#4B4463] mb-1.5">Nome Completo *</label>
                  <input
                    type="text"
                    required
                    value={formData.name}
                    onChange={e => setFormData({...formData, name: e.target.value})}
                    className="w-full px-3.5 py-2.5 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E]"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-[#4B4463] mb-1.5">Telefone / WhatsApp *</label>
                  <input
                    type="tel"
                    required
                    value={formData.phone}
                    onChange={e => setFormData({...formData, phone: e.target.value})}
                    className="w-full px-3.5 py-2.5 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E]"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-[#4B4463] mb-1.5">CPF / CNPJ (para NFS-e)</label>
                  <input
                    type="text"
                    value={formData.cpfCnpj}
                    onChange={e => setFormData({...formData, cpfCnpj: formatCpfCnpjInput(e.target.value)})}
                    placeholder="Opcional — 000.000.000-00"
                    className="w-full px-3.5 py-2.5 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E] tabular-nums"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-[#4B4463] mb-1.5">
                    E-mail (Opcional — NFS-e)
                  </label>
                  <input
                    type="email"
                    value={formData.email}
                    onChange={e => setFormData({...formData, email: e.target.value})}
                    placeholder="cliente@email.com"
                    className="w-full px-3.5 py-2.5 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E]"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-[#4B4463] mb-1.5">
                    Contato no Local (Opcional - Caseiro/Portaria)
                  </label>
                  <input
                    type="tel"
                    value={formData.localPhone}
                    onChange={e => setFormData({...formData, localPhone: e.target.value})}
                    className="w-full px-3.5 py-2.5 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E]"
                  />
                </div>
              </div>
            </div>

            {/* Contrato e Endereço */}
            <div className="space-y-4">
              <div className="bg-[#EFEBF7] text-[#2E0B5C] font-bold text-sm px-4 py-2 rounded-lg">
                Contrato e Endereço
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-[#4B4463] mb-1.5">Valor da Mensalidade (R$) *</label>
                  <input
                    type="number"
                    step="0.01"
                    required
                    value={formData.monthlyFee}
                    onChange={e => setFormData({...formData, monthlyFee: e.target.value})}
                    className="w-full px-3.5 py-2.5 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E] tabular-nums"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-[#4B4463] mb-1.5">Data de Vencimento *</label>
                  <input
                    type="date"
                    required
                    value={formData.dueDate}
                    onChange={e => setFormData({...formData, dueDate: e.target.value})}
                    className="w-full px-3.5 py-2.5 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E]"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-[#4B4463] mb-1.5">Quantidade de Piscinas *</label>
                  <input
                    type="number"
                    min="1"
                    required
                    value={formData.poolCount}
                    onChange={e => setFormData({...formData, poolCount: parseInt(e.target.value) || 1})}
                    className="w-full px-3.5 py-2.5 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E] tabular-nums"
                  />
                </div>

                {(isAdmin || isManager) && (
                  <div>
                    <label className="block text-xs font-bold text-[#4B4463] mb-1.5">Atribuir a Colaborador</label>
                    <select
                      value={formData.employeeId}
                      onChange={e => setFormData({...formData, employeeId: e.target.value})}
                      className="w-full px-3.5 py-2.5 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E]"
                    >
                      <option value="">Não atribuído</option>
                      {employees.map(emp => (
                        <option key={emp.id} value={emp.id}>{emp.name}</option>
                      ))}
                    </select>
                  </div>
                )}

                {/* Tratamento sem Cloro (Alergia / Alternativo) */}
                <div className="md:col-span-2 rounded-xl border border-[#E6E2F0] bg-[#FAF9FC] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <div className="w-8 h-8 rounded-lg bg-[#F3E8FF] text-[#6B21A8] flex items-center justify-center shrink-0 mt-0.5">
                      <Droplets size={16} />
                    </div>
                    <div>
                      <span className="block text-xs font-bold text-[#2E0B5C]">
                        Piscina sem Cloro (Alergia / Tratamento alternativo)
                      </span>
                      <p className="text-[11px] text-[#6B6782] mt-0.5 leading-relaxed">
                        Quando ativado, cloro 0 ppm é tratado como normal no Portal do Cliente (sem alertas de ajuste) e exibe aviso "Sem Cloro" para o técnico nas Rotas.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={chlorineFree}
                    onClick={() => setChlorineFree((prev) => !prev)}
                    className="inline-flex items-center gap-2.5 self-start sm:self-center shrink-0 cursor-pointer"
                  >
                    <span className="text-xs font-semibold text-[#4B4463] whitespace-nowrap">
                      {chlorineFree ? 'Sem Cloro' : 'Com Cloro'}
                    </span>
                    <span
                      className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                        chlorineFree ? 'bg-[#6B21A8]' : 'bg-[#D8D0E8]'
                      }`}
                    >
                      <span
                        className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                          chlorineFree ? 'translate-x-6' : 'translate-x-1'
                        }`}
                      />
                    </span>
                  </button>
                </div>

                {/* Endereço Estruturado para NFS-e Nacional (Busca automática por CEP ou Rua) */}
                <div className="md:col-span-2 rounded-xl border border-[#E6E2F0] bg-[#FAF9FC] p-4 space-y-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <MapPin size={15} className="text-[#6B21A8]" />
                      <span className="text-xs font-bold text-[#2E0B5C]">
                        Endereço Estruturado para NFS-e Nacional (Busca por CEP ou Rua)
                      </span>
                    </div>
                    {fiscalAddress.codigoMunicipioIbge && (
                      <span className="text-[11px] font-mono text-[#5B21B6] bg-[#F3E8FF] px-2 py-0.5 rounded-md tabular-nums">
                        IBGE {fiscalAddress.codigoMunicipioIbge}
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                    <div className="sm:col-span-4">
                      <label className="block text-xs font-semibold text-[#4B4463] mb-1">CEP</label>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={fiscalAddress.cep}
                          onChange={(e) => {
                            const formatted = formatCepInput(e.target.value);
                            updateFiscalAddressField('cep', formatted);
                            const digits = formatted.replace(/\D/g, '');
                            if (digits.length === 8) {
                              handleCepLookup(digits);
                            }
                          }}
                          placeholder="00000-000"
                          className="w-full px-3 py-2 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm font-mono text-[#1E1B2E] tabular-nums"
                        />
                        <button
                          type="button"
                          onClick={() => handleCepLookup()}
                          disabled={lookingUpCep || fiscalAddress.cep.replace(/\D/g, '').length !== 8}
                          title="Buscar endereço pelo CEP"
                          className="px-3 py-2 bg-[#6B21A8] hover:bg-[#581C87] text-white rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1 transition-colors disabled:opacity-50 shrink-0 cursor-pointer whitespace-nowrap"
                        >
                          {lookingUpCep ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />}
                          Buscar
                        </button>
                      </div>
                    </div>

                    <div className="sm:col-span-6">
                      <label className="block text-xs font-semibold text-[#4B4463] mb-1">
                        Logradouro (Rua / Av.)
                      </label>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={fiscalAddress.logradouro}
                          onChange={(e) => updateFiscalAddressField('logradouro', e.target.value)}
                          placeholder="Digite a rua ou preencha pelo CEP"
                          className="w-full px-3 py-2 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E]"
                        />
                        <button
                          type="button"
                          onClick={handleSearchStreetCep}
                          disabled={searchingStreet || fiscalAddress.logradouro.trim().length < 3}
                          title="Descobrir o CEP oficial pelo nome da rua"
                          className="px-2.5 py-2 bg-white hover:bg-[#F3E8FF] border border-[#DCD6E8] text-[#5B21B6] rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1 transition-colors disabled:opacity-50 shrink-0 cursor-pointer whitespace-nowrap"
                        >
                          {searchingStreet ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />}
                          CEP
                        </button>
                      </div>
                    </div>

                    <div className="sm:col-span-2">
                      <label className="block text-xs font-semibold text-[#4B4463] mb-1">Número</label>
                      <input
                        type="text"
                        value={fiscalAddress.numero}
                        onChange={(e) => updateFiscalAddressField('numero', e.target.value)}
                        placeholder="Ex: 120"
                        className="w-full px-3 py-2 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E] tabular-nums"
                      />
                    </div>

                    {streetResults.length > 0 && (
                      <div className="sm:col-span-12 rounded-lg border border-[#DCD6E8] bg-white divide-y divide-[#EFEBF7] max-h-48 overflow-y-auto shadow-xs">
                        <div className="px-3 py-1.5 bg-[#F5F0FF] flex items-center justify-between text-[11px] font-semibold text-[#4C1D95]">
                          <span>Selecione o endereço / CEP correspondente:</span>
                          <button
                            type="button"
                            onClick={() => setStreetResults([])}
                            className="text-[#6B21A8] hover:text-[#2E0B5C] cursor-pointer"
                          >
                            Fechar
                          </button>
                        </div>
                        {streetResults.map((item, idx) => (
                          <button
                            key={`${item.cep}-${idx}`}
                            type="button"
                            onClick={() => applyCepResult(item)}
                            className="w-full px-3 py-2 text-left hover:bg-[#FAF7FF] transition-colors flex flex-wrap items-center justify-between gap-2 text-xs cursor-pointer"
                          >
                            <span className="font-semibold text-[#1E1B2E]">
                              {item.logradouro}
                              {item.complemento ? ` (${item.complemento})` : ''}
                              {item.bairro ? ` — ${item.bairro}` : ''}
                            </span>
                            <span className="font-mono text-[11px] text-[#5B21B6] bg-[#F3E8FF] px-2 py-0.5 rounded tabular-nums shrink-0">
                              {formatCepInput(item.cep)} · {item.cidade}/{item.uf}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}

                    <div className="sm:col-span-4">
                      <label className="block text-xs font-semibold text-[#4B4463] mb-1">Complemento</label>
                      <input
                        type="text"
                        value={fiscalAddress.complemento || ''}
                        onChange={(e) => updateFiscalAddressField('complemento', e.target.value)}
                        placeholder="Casa, Apto, Condomínio"
                        className="w-full px-3 py-2 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E]"
                      />
                    </div>

                    <div className="sm:col-span-3">
                      <label className="block text-xs font-semibold text-[#4B4463] mb-1">Bairro</label>
                      <input
                        type="text"
                        value={fiscalAddress.bairro}
                        onChange={(e) => updateFiscalAddressField('bairro', e.target.value)}
                        placeholder="Bairro"
                        className="w-full px-3 py-2 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E]"
                      />
                    </div>

                    <div className="sm:col-span-3">
                      <label className="block text-xs font-semibold text-[#4B4463] mb-1">Cidade</label>
                      <input
                        type="text"
                        value={fiscalAddress.cidade}
                        onChange={(e) => updateFiscalAddressField('cidade', e.target.value)}
                        placeholder="Campo Grande"
                        className="w-full px-3 py-2 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E]"
                      />
                    </div>

                    <div className="sm:col-span-2">
                      <label className="block text-xs font-semibold text-[#4B4463] mb-1">UF</label>
                      <input
                        type="text"
                        maxLength={2}
                        value={fiscalAddress.uf}
                        onChange={(e) => updateFiscalAddressField('uf', e.target.value)}
                        placeholder="MS"
                        className="w-full px-3 py-2 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm font-mono uppercase text-[#1E1B2E]"
                      />
                    </div>
                  </div>
                </div>

                <div className="md:col-span-2">
                  <label className="block text-xs font-bold text-[#4B4463] mb-1.5">
                    Endereço Completo (Mapa e Rotas) *
                  </label>
                  <input
                    type="text"
                    required
                    value={formData.address}
                    onChange={e => setFormData({...formData, address: e.target.value})}
                    placeholder="Preenchido automaticamente pelo CEP ou digite manualmente"
                    className="w-full px-3.5 py-2.5 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm text-[#1E1B2E]"
                  />
                  {formData.address && formData.address.length > 5 && (
                    <div className="mt-3 rounded-xl overflow-hidden border border-[#E6E2F0] h-48 sm:h-64 relative bg-[#F5F4F9]">
                      <iframe
                        title="Map Preview"
                        width="100%"
                        height="100%"
                        style={{ border: 0 }}
                        loading="lazy"
                        allowFullScreen
                        referrerPolicy="no-referrer-when-downgrade"
                        src={`https://maps.google.com/maps?q=${encodeURIComponent(formData.address)}&t=&z=16&ie=UTF8&iwloc=&output=embed`}
                      ></iframe>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Programação de Visitas */}
            <div className="space-y-4">
              <div className="bg-[#EFEBF7] text-[#2E0B5C] font-bold text-sm px-4 py-2 rounded-lg">
                Programação de Visitas
              </div>
              <div className="space-y-4">
                <div>
                  <label className="block text-xs font-bold text-[#4B4463] mb-2">Dias de Visita</label>
                  <div className="flex flex-wrap gap-2">
                    {DAYS_OF_WEEK.map(day => (
                      <button
                        key={day}
                        type="button"
                        onClick={() => handleDayToggle(day)}
                        className={`px-4 py-2 rounded-lg text-xs sm:text-sm font-semibold transition-all cursor-pointer ${
                          formData.visitDays.includes(day)
                            ? 'bg-[#6B21A8] text-white shadow-xs'
                            : 'bg-[#FAF9FC] text-[#4B4463] border border-[#DCD6E8] hover:bg-[#F3E8FF] hover:text-[#6B21A8]'
                        }`}
                      >
                        {day}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-[#4B4463] mb-2">
                    Adicionar Data de Visita Avulsa
                    <span className="block text-xs text-[#6B6782] font-normal mt-0.5">
                      (Para uma visita excepcional fora do padrão semanal)
                    </span>
                  </label>
                  <div className="flex gap-2 mb-2">
                    <input 
                      type="date"
                      value={extraVisitInput}
                      onChange={(e) => setExtraVisitInput(e.target.value)}
                      className="px-3.5 py-2 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        if (extraVisitInput) {
                          if (!formData.extraVisits.includes(extraVisitInput)) {
                            setFormData(prev => ({ ...prev, extraVisits: [...prev.extraVisits, extraVisitInput] }));
                          }
                          setExtraVisitInput('');
                        }
                      }}
                      className="bg-white border border-[#D8D0E8] text-[#5B21B6] px-4 py-2 rounded-lg font-semibold text-sm hover:bg-[#F5F0FF] transition-colors cursor-pointer"
                    >
                      Adicionar
                    </button>
                  </div>
                  <p className="text-xs text-amber-700 mb-2 font-medium bg-amber-50 border border-amber-200/70 inline-block px-2.5 py-1 rounded-lg">
                    Lembre-se: Você precisa clicar em "Finalizar Cadastro" no final da página para gravar as datas adicionadas.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {formData.extraVisits.map((evtDate, index) => {
                      if (!evtDate) return null;
                      const dateStr = String(evtDate);
                      const parts = dateStr.split('-');
                      const formattedDate = parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : dateStr;
                      return (
                      <span key={`evt-${index}`} className="bg-[#F3E8FF] text-[#6B21A8] border border-[#E2D4F8] px-3 py-1 rounded-full text-xs font-semibold flex items-center">
                        {formattedDate}
                        <button 
                          type="button"
                          onClick={() => setFormData(prev => ({ ...prev, extraVisits: prev.extraVisits.filter(d => d !== evtDate) }))}
                          className="ml-2 text-[#6B21A8] hover:text-[#2E0B5C] focus:outline-none cursor-pointer"
                        >
                          <X size={14} />
                        </button>
                      </span>
                    )})}
                  </div>
                </div>
              </div>
            </div>

            <div className="pt-4 border-t border-[#EFEBF7] flex justify-end gap-3">
              <button
                type="button"
                onClick={() => navigate('/clients')}
                className="px-5 py-2.5 bg-white border border-[#D8D0E8] text-[#5B21B6] rounded-lg font-semibold text-sm hover:bg-[#F5F0FF] transition-colors cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={loading}
                className="bg-[#6B21A8] hover:bg-[#581C87] text-white px-6 py-2.5 rounded-lg font-semibold text-sm transition-colors disabled:opacity-50 shadow-xs cursor-pointer"
              >
                {loading ? 'Salvando...' : 'Finalizar Cadastro'}
              </button>
            </div>
          </form>
        </div>
      </div>

      {id && (
        <div className="bg-white rounded-2xl border border-[#E6E2F0] shadow-[0_1px_3px_rgba(46,11,92,0.05)] overflow-hidden">
          <div className="bg-[#FAF9FC] px-6 py-4 border-b border-[#EFEBF7] flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-[#F3E8FF] text-[#6B21A8] flex items-center justify-center shrink-0">
              <History size={18} />
            </div>
            <div>
              <h2 className="text-base font-bold text-[#1E1B2E]">Histórico de Visitas</h2>
              <p className="text-xs text-[#6B6782]">Registre e visualize as visitas realizadas a este cliente.</p>
            </div>
          </div>

          <div className="p-6">
            <form onSubmit={handleAddVisit} className="mb-6">
              <label className="block text-xs font-bold text-[#4B4463] mb-2">Nova Visita / Observação</label>
              <div className="flex gap-3">
                <input
                  type="text"
                  required
                  value={newVisitNotes}
                  onChange={(e) => setNewVisitNotes(e.target.value)}
                  placeholder="Ex: Limpeza realizada, parâmetros ajustados..."
                  className="flex-1 px-3.5 py-2.5 bg-white border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none transition-colors text-sm"
                />
                <button
                  type="submit"
                  disabled={addingVisit || !newVisitNotes.trim()}
                  className="bg-[#6B21A8] hover:bg-[#581C87] text-white px-4 py-2.5 rounded-lg font-semibold text-sm transition-colors disabled:opacity-50 flex items-center shrink-0 cursor-pointer"
                >
                  <Plus size={17} className="mr-1" />
                  {addingVisit ? 'Adicionando...' : 'Adicionar'}
                </button>
              </div>
            </form>

            {visits.length === 0 ? (
              <div className="text-[#6B6782] text-sm py-6 bg-[#FAF9FC] rounded-xl text-center border border-dashed border-[#DCD6E8]">
                Nenhuma visita registrada para este cliente.
              </div>
            ) : (
              <div className="space-y-4">
                {visits.map(visit => (
                  <div key={visit.id} className="border border-[#EFEBF7] rounded-xl p-4 bg-[#FAF9FC]">
                    <div className="flex justify-between items-start mb-2">
                      <span className="text-xs font-bold text-[#5B21B6] tabular-nums">
                        {visit.date ? new Date(visit.date).toLocaleDateString('pt-BR', {
                          day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
                        }) : 'Data não disponível'}
                      </span>
                      {isAdmin && visit.location && (
                        <button 
                          type="button"
                          onClick={() => {
                            const [lat, lng] = visit.location.split(',');
                            openMap({ lat: parseFloat(lat), lng: parseFloat(lng) });
                          }}
                          className="text-xs font-semibold text-[#6B21A8] bg-[#F3E8FF] px-2.5 py-1 rounded-lg hover:bg-[#E9D5FF] flex items-center transition-colors border-none cursor-pointer"
                        >
                          Ver Localização
                        </button>
                      )}
                    </div>
                    {(() => {
                      const parsedMulti = parseMultiPoolVisit(visit.notes, visit.photo_urls, visit.photo_url);
                      if (!parsedMulti.isMultiPool) {
                        return (
                          <>
                            <p className="text-sm text-[#1E1B2E] whitespace-pre-wrap">{visit.notes}</p>
                            {visit.photo_url && (!visit.photo_urls || visit.photo_urls.length === 0) && (
                              <div className="mt-3">
                                <img 
                                  src={visit.photo_url} 
                                  alt="Foto da visita" 
                                  onClick={() => setFullscreenImage(visit.photo_url)}
                                  className="max-w-full h-auto max-h-64 rounded-lg border border-[#E6E2F0] cursor-pointer hover:opacity-90 transition-opacity" 
                                />
                              </div>
                            )}

                            {visit.photo_urls && visit.photo_urls.length > 0 && (
                              <div className="mt-3 flex gap-2 overflow-x-auto pb-2">
                                {visit.photo_urls.map((photo: string, index: number) => (
                                   <img 
                                     key={index}
                                     src={photo} 
                                     alt={`Foto da visita ${index}`} 
                                     onClick={() => setFullscreenImage(photo)}
                                     className="w-32 h-32 object-cover rounded-lg shadow-xs border border-[#E6E2F0] cursor-pointer hover:opacity-90 transition-opacity shrink-0" 
                                   />
                                ))}
                              </div>
                            )}
                          </>
                        );
                      }

                      return (
                        <div className="space-y-3 mt-1">
                          {parsedMulti.prefixNote && (
                            <p className="text-xs font-semibold text-[#5B21B6] bg-[#F5F0FF] px-3 py-1.5 rounded-lg border border-[#E6DCF8]">
                              {parsedMulti.prefixNote}
                            </p>
                          )}
                          {parsedMulti.pools.map((pool) => (
                            <div
                              key={pool.poolIndex}
                              className="rounded-xl border border-[#DDD6EB] bg-white overflow-hidden"
                            >
                              <div className="px-3 py-2 bg-[#F5F0FF] border-b border-[#EFEBF7] flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                  <Droplets size={14} className="text-[#6B21A8]" />
                                  <span className="text-xs font-extrabold text-[#2E0B5C]">{pool.poolName}</span>
                                </div>
                                {pool.photos.length > 0 && (
                                  <span className="text-[11px] font-bold text-[#6B21A8]">
                                    {pool.photos.length} {pool.photos.length === 1 ? 'foto' : 'fotos'}
                                  </span>
                                )}
                              </div>
                              <div className="p-3 space-y-2 text-xs text-[#1E1B2E]">
                                {pool.mainNotes && (
                                  <p className="whitespace-pre-wrap text-[#1E1B2E]">{pool.mainNotes}</p>
                                )}
                                {pool.tarefas.length > 0 && (
                                  <div>
                                    <span className="font-bold text-[#5B21B6] uppercase text-[10px]">Tarefas:</span>{' '}
                                    <span>{pool.tarefas.join(' • ')}</span>
                                  </div>
                                )}
                                {pool.parametros.length > 0 && (
                                  <div className="flex flex-wrap gap-1.5">
                                    {pool.parametros.map((p, i) => (
                                      <span key={i} className="px-2 py-0.5 rounded bg-[#FAF9FC] border border-[#E6E2F0] font-semibold">
                                        {p.label}: <strong className="text-[#6B21A8]">{p.value}</strong>
                                      </span>
                                    ))}
                                  </div>
                                )}
                                {pool.produtos.length > 0 && (
                                  <div>
                                    <span className="font-bold text-[#5B21B6] uppercase text-[10px]">Produtos:</span>{' '}
                                    <span>{pool.produtos.join(', ')}</span>
                                  </div>
                                )}
                                {pool.photos.length > 0 && (
                                  <div className="pt-1 flex gap-2 overflow-x-auto pb-1">
                                    {pool.photos.map((photo: string, pIdx: number) => (
                                      <div key={pIdx} className="relative shrink-0">
                                        <img
                                          src={photo}
                                          alt={`${pool.poolName} - Foto ${pIdx + 1}`}
                                          onClick={() => setFullscreenImage(photo)}
                                          className="w-28 h-28 object-cover rounded-lg shadow-xs border border-[#E6E2F0] cursor-pointer hover:opacity-90 transition-opacity"
                                        />
                                        <span className="absolute bottom-1 left-1 bg-black/70 text-white text-[10px] font-bold px-1.5 py-0.5 rounded">
                                          Foto {pIdx + 1}
                                        </span>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            </div>
                          ))}
                          {parsedMulti.unlinkedPhotos.length > 0 && (
                            <div className="flex gap-2 overflow-x-auto pb-1">
                              {parsedMulti.unlinkedPhotos.map((photo: string, idx: number) => (
                                <img
                                  key={idx}
                                  src={photo}
                                  alt={`Foto adicional ${idx + 1}`}
                                  onClick={() => setFullscreenImage(photo)}
                                  className="w-28 h-28 object-cover rounded-lg shadow-xs border border-[#E6E2F0] cursor-pointer hover:opacity-90 transition-opacity shrink-0"
                                />
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Fullscreen Image Modal */}
      {fullscreenImage && (
        <div className="fixed inset-0 bg-[#1B0638]/90 z-[100] flex items-center justify-center p-4">
          <button 
            onClick={() => setFullscreenImage(null)}
            className="absolute top-4 right-4 text-white hover:text-purple-200 p-2 cursor-pointer"
          >
            <X size={32} />
          </button>
          <img 
            src={fullscreenImage} 
            alt="Foto em tela cheia" 
            className="max-w-full max-h-[85vh] object-contain rounded-lg"
          />
          <a 
            href={fullscreenImage} 
            download={`visita_${id}_${new Date().getTime()}.jpg`}
            className="absolute bottom-8 bg-[#6B21A8] hover:bg-[#581C87] text-white px-6 py-3 rounded-full font-semibold transition-colors flex items-center shadow-lg"
          >
            <Download size={20} className="mr-2" />
            Baixar Foto
          </a>
        </div>
      )}
    </div>
  );
}

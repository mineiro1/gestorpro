import React, { useEffect, useState, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import { Edit, Trash2, Plus, MapPin, RefreshCw, UserCircle } from 'lucide-react';
import { openMap } from '../lib/maps';
import { useRealtimeUpdates } from '../hooks/useRealtimeUpdates';
import { GenericPageSkeleton } from '../components/SkeletonLoaders';

export default function Employees() {
  const { userProfile, isAdmin, isManager } = useAuth();
  
  const adminId = userProfile?.role === 'admin' ? userProfile.uid : userProfile?.adminId;
  const refreshTrigger = useRealtimeUpdates(['users'], 'admin_id', adminId);

  const [employees, setEmployees] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [employeeToDelete, setEmployeeToDelete] = useState<any>(null);
  const [filterActive, setFilterActive] = useState(true);
  const [hardDeleteModalOpen, setHardDeleteModalOpen] = useState(false);
  const [employeeToHardDelete, setEmployeeToHardDelete] = useState<any>(null);

  const fetchEmployees = useCallback(async (isManual = false) => {
    if (!userProfile?.uid) return;
    if (isManual) setIsRefreshing(true);

    const adminId = isAdmin ? userProfile.uid : userProfile.adminId;
    try {
      const { data, error } = await supabase
        .from('users')
        .select('*')
        .eq('admin_id', adminId)
        .in('role', ['employee', 'manager']);
        
      if (error) {
        console.error(error);
        return;
      }
      if (data) {
        setEmployees(data);
      }
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
      if (isManual) {
        setTimeout(() => setIsRefreshing(false), 400);
      }
    }
  }, [userProfile, isAdmin]);

  useEffect(() => {
    fetchEmployees();

    const adminId = isAdmin ? userProfile?.uid : userProfile?.adminId;
    if (!adminId) return;

    const channel = supabase.channel('employees_realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'users', filter: `admin_id=eq.${adminId}` }, () => fetchEmployees())
      .subscribe();

    const handleFocus = () => fetchEmployees();
    const handleGlobal = () => fetchEmployees(true);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('app-global-refresh', handleGlobal);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') fetchEmployees();
    });

    return () => {
      supabase.removeChannel(channel);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('app-global-refresh', handleGlobal);
    };
  }, [userProfile, refreshTrigger, fetchEmployees, isAdmin]);

  const handleDeleteClick = (employee: any) => {
    setEmployeeToDelete(employee);
    setDeleteModalOpen(true);
  };

  const confirmDelete = async () => {
    if (!employeeToDelete || !userProfile) return;
    try {
      const { error } = await supabase.from('users').update({ active: false }).eq('id', employeeToDelete.id);
      if (error) throw error;
      
      setEmployees(prev => prev.map(e => e.id === employeeToDelete.id ? { ...e, active: false } : e));
      setDeleteModalOpen(false);
      setEmployeeToDelete(null);
    } catch (error) {
      console.error(error);
      alert("Erro ao inativar colaborador.");
    }
  };

  const reactivateEmployee = async (employeeId: string) => {
    try {
      const { error } = await supabase.from('users').update({ active: true }).eq('id', employeeId);
      if (error) throw error;
      setEmployees(prev => prev.map(e => e.id === employeeId ? { ...e, active: true } : e));
    } catch (err) {
       console.error(err);
       alert("Erro ao reativar colaborador.");
    }
  };

  const handleHardDeleteClick = (employee: any) => {
    setEmployeeToHardDelete(employee);
    setHardDeleteModalOpen(true);
  };

  const executeHardDelete = async () => {
    if (!employeeToHardDelete) return;
    try {
      // Cleanup sessions
      await supabase.from('chat_sessions').update({ employee_id: null }).eq('employee_id', employeeToHardDelete.id);
      const empVisits = await supabase.from('visits').select('id').eq('employee_id', employeeToHardDelete.id);
      if (empVisits.data && empVisits.data.length > 0) {
          await supabase.from('chat_sessions').update({ visit_id: null }).in('visit_id', empVisits.data.map(v => v.id));
      }
      await supabase.from('visits').delete().eq('employee_id', employeeToHardDelete.id);
      await supabase.from('oneoffjobs').delete().eq('employee_id', employeeToHardDelete.id);
      await supabase.from('clients').update({ employee_id: null }).eq('employee_id', employeeToHardDelete.id);
      
      const { error } = await supabase.from('users').delete().eq('id', employeeToHardDelete.id);
      if (error) throw error;
      
      setEmployees(prev => prev.filter(e => e.id !== employeeToHardDelete.id));
      setHardDeleteModalOpen(false);
      setEmployeeToHardDelete(null);
    } catch (err) {
       console.error(err);
    }
  };

  if (loading) return <GenericPageSkeleton rows={4} />;

  const activeCount = employees.filter(e => e.active !== false).length;
  const inactiveCount = employees.filter(e => e.active === false).length;
  const filteredEmployees = employees.filter(emp => filterActive ? emp.active !== false : emp.active === false);

  return (
    <div className="space-y-5">
      {/* Banner Header matching reference screenshot */}
      <div className="rs-card overflow-hidden relative">
        <div className="h-1.5 w-full bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED]" />
        <div className="p-5 sm:p-6 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 relative z-10">
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shadow-xs shrink-0">
              <UserCircle size={24} />
            </div>
            <div>
              <h1 className="text-xl sm:text-2xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight">Colaboradores</h1>
              <p className="text-xs sm:text-sm text-[#6B6782] dark:text-[#A89EC0]">Gerencie a equipe de campo, administrativos e gestores.</p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 w-full sm:w-auto justify-end">
            <button
              onClick={() => fetchEmployees(true)}
              disabled={isRefreshing}
              className="flex items-center justify-center bg-white border border-[#D8D0E8] text-[#5B21B6] px-3.5 py-2 rounded-lg hover:bg-[#F5F0FF] transition-all font-semibold text-sm shrink-0 disabled:opacity-60 whitespace-nowrap cursor-pointer"
              title="Atualizar lista de colaboradores"
            >
              <RefreshCw size={16} className={`mr-1.5 text-[#6B21A8] ${isRefreshing ? 'animate-spin' : ''}`} />
              <span>{isRefreshing ? 'Atualizando...' : 'Atualizar'}</span>
            </button>
            {isAdmin && (
              <Link
                to="/employees/new"
                className="bg-[#6B21A8] hover:bg-[#581C87] text-white px-4 py-2 rounded-lg flex items-center transition-colors text-sm font-semibold shadow-xs whitespace-nowrap shrink-0"
              >
                <Plus size={18} className="mr-1.5" />
                Novo Colaborador
              </Link>
            )}
          </div>
        </div>
      </div>

      {/* Main List Card */}
      <div className="bg-white rounded-2xl border border-[#E6E2F0] shadow-[0_1px_3px_rgba(46,11,92,0.05)] overflow-hidden">
        <div className="px-5 sm:px-6 flex items-center gap-6 border-b border-[#EFEBF7]">
          <button
            onClick={() => setFilterActive(true)}
            className={`py-3.5 border-b-2 font-semibold text-sm transition-colors cursor-pointer ${
              filterActive
                ? 'border-[#6B21A8] text-[#6B21A8]'
                : 'border-transparent text-[#6B6782] hover:text-[#2E0B5C]'
            }`}
          >
            Ativos ({activeCount})
          </button>
          <button
            onClick={() => setFilterActive(false)}
            className={`py-3.5 border-b-2 font-semibold text-sm transition-colors cursor-pointer ${
              !filterActive
                ? 'border-[#6B21A8] text-[#6B21A8]'
                : 'border-transparent text-[#6B6782] hover:text-[#2E0B5C]'
            }`}
          >
            Inativos ({inactiveCount})
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-[#FAF9FC] border-b border-[#EFEBF7]">
                <th className="py-3.5 px-5 text-xs font-bold text-[#4B4463] uppercase tracking-wider">Nome</th>
                <th className="py-3.5 px-4 text-xs font-bold text-[#4B4463] uppercase tracking-wider">Cargo</th>
                <th className="py-3.5 px-4 text-xs font-bold text-[#4B4463] uppercase tracking-wider">Telefone</th>
                <th className="py-3.5 px-4 text-xs font-bold text-[#4B4463] uppercase tracking-wider">Status</th>
                <th className="py-3.5 px-5 text-xs font-bold text-[#4B4463] uppercase tracking-wider text-right">Ações</th>
              </tr>
            </thead>
            <tbody className="text-[#1E1B2E] divide-y divide-[#F1EEF8]">
              {filteredEmployees.length === 0 ? (
                <tr>
                  <td colSpan={5} className="p-8 text-center text-[#6B6782] text-sm">
                    {employees.length === 0 ? 'Nenhum colaborador cadastrado.' : 'Nenhum colaborador encontrado.'}
                  </td>
                </tr>
              ) : (
                filteredEmployees.map((employee) => (
                  <tr key={employee.id} className="hover:bg-[#FAF8FF] transition-colors">
                    <td className="py-3.5 px-5">
                      <div className="flex items-center gap-3">
                        <div className="w-9 h-9 rounded-full bg-[#F3E8FF] text-[#6B21A8] flex items-center justify-center font-bold text-sm shrink-0">
                          {employee.name?.charAt(0).toUpperCase() || 'F'}
                        </div>
                        <span className="font-bold text-[#5B21B6] text-sm">{employee.name}</span>
                      </div>
                    </td>
                    <td className="py-3.5 px-4 text-sm text-[#4B4463] font-medium">
                      {employee.role === 'manager' ? 'Gestor' : 'Técnico de Campo'}
                    </td>
                    <td className="py-3.5 px-4 text-sm text-[#4B4463] font-medium tabular-nums">{employee.phone}</td>
                    <td className="py-3.5 px-4">
                      {employee.active !== false ? (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200/70">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                          Ativo
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-slate-100 text-slate-600 border border-slate-200">
                          <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
                          Inativo
                        </span>
                      )}
                    </td>
                    <td className="py-3.5 px-5">
                      <div className="flex justify-end items-center gap-1.5">
                        {(employee.whatsapp_settings?.fleet_telemetry || employee.last_location) && (
                          <button
                            onClick={() => {
                              const rawLoc = employee.whatsapp_settings?.fleet_telemetry || employee.last_location;
                              let lat, lng;
                              if (typeof rawLoc === 'object' && rawLoc !== null) {
                                  lat = rawLoc.lat;
                                  lng = rawLoc.lng;
                              } else if (typeof rawLoc === 'string') {
                                  try {
                                    const parsed = JSON.parse(rawLoc);
                                    if (parsed && parsed.lat) {
                                        lat = parsed.lat;
                                        lng = parsed.lng;
                                    } else {
                                        const parts = rawLoc.split(',');
                                        if (parts.length >= 2) {
                                          lat = parseFloat(parts[0]);
                                          lng = parseFloat(parts[1]);
                                        }
                                    }
                                  } catch (e) {
                                      const parts = rawLoc.split(',');
                                      if (parts.length >= 2) {
                                        lat = parseFloat(parts[0]);
                                        lng = parseFloat(parts[1]);
                                      }
                                  }
                              }
                              if(lat && lng) {
                                  openMap({ lat, lng });
                              }
                            }}
                            className="p-2 text-emerald-600 hover:bg-emerald-50 rounded-lg transition-colors cursor-pointer"
                            title="Ver Localização Atual"
                          >
                            <MapPin size={17} />
                          </button>
                        )}
                        {isAdmin && (
                          <>
                            <Link
                              to={`/employees/${employee.id}`}
                              className="p-2 text-[#5B21B6] hover:bg-[#F3E8FF] rounded-lg transition-colors"
                              title="Editar"
                            >
                              <Edit size={17} />
                            </Link>
                            {employee.active !== false ? (
                              <button
                                onClick={() => handleDeleteClick(employee)}
                                className="p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors cursor-pointer"
                                title="Inativar"
                              >
                                <Trash2 size={17} />
                              </button>
                            ) : (
                              <div className="flex items-center gap-1.5">
                                <button
                                  onClick={() => reactivateEmployee(employee.id)}
                                  className="px-2.5 py-1 text-emerald-700 bg-emerald-50 hover:bg-emerald-100 rounded-lg transition-colors font-semibold text-xs cursor-pointer"
                                >
                                  Reativar
                                </button>
                                <button
                                  onClick={() => handleHardDeleteClick(employee)}
                                  className="px-2.5 py-1 text-red-600 bg-red-50 hover:bg-red-100 rounded-lg transition-colors font-semibold text-xs whitespace-nowrap cursor-pointer"
                                  title="Excluir Definitivamente"
                                >
                                  Apagar Teste
                                </button>
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <div className="px-5 py-3 bg-[#FAF9FC] border-t border-[#EFEBF7] text-xs font-medium text-[#6B6782] tabular-nums">
          1–{filteredEmployees.length} de {filteredEmployees.length} registros
        </div>
      </div>

      {/* Delete Modal */}
      {deleteModalOpen && (
        <div className="fixed inset-0 bg-[#1B0638]/50 backdrop-blur-xs z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-[#E6E2F0] p-6 max-w-sm w-full shadow-2xl">
            <h3 className="text-lg font-bold text-[#1E1B2E] mb-2">Inativar Colaborador</h3>
            <p className="text-[#6B6782] text-sm mb-6">Deseja inativar {employeeToDelete?.name}? Ele perderá acesso ao sistema imediatamente.</p>
            <div className="flex justify-end space-x-3">
              <button
                onClick={() => setDeleteModalOpen(false)}
                className="px-4 py-2 text-[#5B21B6] bg-white border border-[#D8D0E8] hover:bg-[#F5F0FF] rounded-lg font-semibold text-sm transition-colors cursor-pointer"
              >
                Não
              </button>
              <button
                onClick={confirmDelete}
                className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 font-semibold text-sm transition-colors cursor-pointer"
              >
                Sim, inativar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Hard Delete Modal */}
      {hardDeleteModalOpen && (
        <div className="fixed inset-0 bg-[#1B0638]/50 backdrop-blur-xs z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-[#E6E2F0] p-6 max-w-sm w-full shadow-2xl">
            <h3 className="text-lg font-bold text-[#1E1B2E] mb-2">Excluir Definitivamente</h3>
            <p className="text-sm mb-6 font-semibold text-red-600">
              Atenção: Isso excluirá PERMANENTEMENTE {employeeToHardDelete?.name} e os seus vínculos (ideal para testes). Esta ação não tem volta. Tem certeza?
            </p>
            <div className="flex justify-end space-x-3">
              <button
                onClick={() => { setHardDeleteModalOpen(false); setEmployeeToHardDelete(null); }}
                className="px-4 py-2 text-[#5B21B6] bg-white border border-[#D8D0E8] hover:bg-[#F5F0FF] rounded-lg font-semibold text-sm transition-colors cursor-pointer"
              >
                Cancelar
              </button>
              <button
                onClick={executeHardDelete}
                className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 font-semibold text-sm transition-colors cursor-pointer"
              >
                Sim, Excluir Tudo
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

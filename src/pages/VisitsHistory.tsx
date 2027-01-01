import React, { useEffect, useState, useCallback } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import { History, MapPin, X, Download, Filter, Edit, Trash2, RefreshCw, Droplets, Eye, CheckCircle, Camera, Clock } from 'lucide-react';
import { Link } from 'react-router-dom';
import { openMap } from '../lib/maps';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { useRealtimeUpdates } from '../hooks/useRealtimeUpdates';
import { GenericPageSkeleton } from '../components/SkeletonLoaders';
import { parseMultiPoolVisit, getVisitPhotoLabels } from '../lib/multiPoolReport';
import {
  extractRemoteSubmissionInfo,
  extractVisitTiming,
  formatCleaningDuration,
  formatDistanceShort,
  formatTimeHHMM,
  getArrivalSourceLabel,
} from '../lib/visitGeofenceService';

export default function VisitsHistory() {
  const { userProfile, isAdmin, isManager } = useAuth();
  
  const adminId = userProfile?.role === 'admin' ? userProfile.uid : userProfile?.adminId;
  const refreshTrigger = useRealtimeUpdates(['visits'], 'admin_id', adminId);

  const [visits, setVisits] = useState<any[]>([]);
  const [clients, setClients] = useState<Record<string, any>>({});
  const [employees, setEmployees] = useState<Record<string, any>>({});
  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [fullscreenImage, setFullscreenImage] = useState<string | null>(null);
  const [viewingVisitDetails, setViewingVisitDetails] = useState<any | null>(null);

  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [visitToDelete, setVisitToDelete] = useState<string | null>(null);

  // Filters
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [selectedEmployeeFilter, setSelectedEmployeeFilter] = useState('');

  const fetchData = useCallback(async (isManual = false) => {
    if (!userProfile?.uid) return;
    if (isManual) setIsRefreshing(true);
    
    try {
      const targetAdminId = isAdmin ? userProfile.uid : userProfile.adminId;

      // Fetch Clients
      const { data: clientsData } = await supabase.from('clients').select('*').eq('admin_id', targetAdminId);
      if (clientsData) {
        const cMap: Record<string, any> = {};
        clientsData.forEach(doc => { cMap[doc.id] = { id: doc.id, ...doc }; });
        setClients(cMap);
      }

      // Fetch Employees
      const { data: usersData } = await supabase.from('users').select('*').eq('admin_id', targetAdminId);
      if (usersData) {
        const eMap: Record<string, any> = {};
        usersData.forEach(doc => { eMap[doc.id] = { id: doc.id, ...doc }; });
        setEmployees(eMap);
      }

      // Fetch Visits
      let queryBuilder = supabase.from('visits').select('*').eq('admin_id', targetAdminId).order('date', { ascending: false });
      if (!isAdmin && !isManager) {
         queryBuilder = queryBuilder.eq('employee_id', userProfile.uid);
      }
      
      const { data: visitsData } = await queryBuilder;
      if (visitsData) {
        setVisits(visitsData);
      }
    } catch (err) {
      console.error('Erro ao buscar histórico de visitas:', err);
    } finally {
      setLoading(false);
      if (isManual) {
        setTimeout(() => setIsRefreshing(false), 400);
      }
    }
  }, [userProfile, isAdmin, isManager]);

  useEffect(() => {
    fetchData();

    const targetAdminId = isAdmin ? userProfile?.uid : userProfile?.adminId;
    if (!targetAdminId) return;

    const channel = supabase.channel('visits-history')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'visits', filter: `admin_id=eq.${targetAdminId}` }, () => fetchData())
      .subscribe();

    const handleFocus = () => fetchData();
    const handleGlobal = () => fetchData(true);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('app-global-refresh', handleGlobal);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') fetchData();
    });

    return () => {
      supabase.removeChannel(channel);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('app-global-refresh', handleGlobal);
    };
  }, [fetchData, refreshTrigger, userProfile, isAdmin]);

  const filteredVisits = visits.filter(visit => {
    let keep = true;
    if (startDate) {
      if (visit.date) {
        const vDate = new Date(visit.date);
        const [year, month, day] = startDate.split('-').map(Number);
        const start = new Date(year, month - 1, day, 0, 0, 0);
        if (vDate < start) keep = false;
      }
    }
    if (endDate) {
      if (visit.date) {
        const vDate = new Date(visit.date);
        const [year, month, day] = endDate.split('-').map(Number);
        const end = new Date(year, month - 1, day, 23, 59, 59, 999);
        if (vDate > end) keep = false;
      }
    }
    if (selectedEmployeeFilter && visit.employee_id !== selectedEmployeeFilter) {
      keep = false;
    }
    return keep;
  });

  const cleaningTimeSummary = React.useMemo(() => {
    let totalMinutes = 0;
    let timedCount = 0;
    let gpsDetectedCount = 0;
    for (const v of filteredVisits) {
      const timing = extractVisitTiming(v.location);
      if (timing) {
        totalMinutes += timing.durationMinutes;
        timedCount += 1;
        if (
          timing.arrivalSource === 'gps_geofence' ||
          timing.arrivalSource === 'gps_background_trail'
        ) {
          gpsDetectedCount += 1;
        }
      }
    }
    return {
      timedCount,
      gpsDetectedCount,
      avgMinutes: timedCount > 0 ? Math.round(totalMinutes / timedCount) : 0,
      totalMinutes,
    };
  }, [filteredVisits]);

  // Edit Modal State
  const [editingVisit, setEditingVisit] = useState<any | null>(null);
  const [editDate, setEditDate] = useState<string>('');
  const [editNotes, setEditNotes] = useState<string>('');
  const [isUpdating, setIsUpdating] = useState(false);

  const formatDateTimeLocal = (timestamp: any) => {
    if (!timestamp) return '';
    const date = new Date(timestamp);
    const tzoffset = date.getTimezoneOffset() * 60000; // offset in milliseconds
    const localISOTime = (new Date(date.getTime() - tzoffset)).toISOString().slice(0, 16);
    return localISOTime;
  };

  const handleEditClick = (visit: any) => {
    setEditingVisit(visit);
    setEditNotes(visit.notes || '');
    setEditDate(formatDateTimeLocal(visit.date));
  };

  const handeSaveEdit = async () => {
    if (!editingVisit) return;
    setIsUpdating(true);
    try {
      const { error } = await supabase.from('visits').update({
         notes: editNotes,
         date: new Date(editDate).toISOString()
      }).eq('id', editingVisit.id);
      
      if (error) throw error;
      setEditingVisit(null);
    } catch (e: any) {
      console.error(e);
      alert('Erro ao atualizar visita: ' + e.message);
    } finally {
      setIsUpdating(false);
    }
  };

  const handleDeleteVisitClick = (visitId: string) => {
    setVisitToDelete(visitId);
    setDeleteModalOpen(true);
  };

  const confirmDeleteVisit = async () => {
    if (!visitToDelete) return;
    try {
      await supabase.from('chat_sessions').update({ visit_id: null }).eq('visit_id', visitToDelete);
      const { error } = await supabase.from('visits').delete().eq('id', visitToDelete);
      if (error) throw error;
      
      setVisits(prev => prev.filter(v => v.id !== visitToDelete));
      setDeleteModalOpen(false);
      setVisitToDelete(null);
    } catch (e: any) {
      console.error(e);
      alert('Erro ao excluir visita: ' + e.message);
    }
  };

  const handleGenerateReport = () => {
    const doc = new jsPDF();
    
    doc.setFontSize(18);
    doc.text('Relatório de Visitas', 14, 22);
    
    doc.setFontSize(10);
    let subtitle = '';
    if (startDate || endDate) {
      subtitle += `Período: ${startDate ? startDate.split('-').reverse().join('/') : 'Início'} até ${endDate ? endDate.split('-').reverse().join('/') : 'Hoje'} `;
    }
    if (selectedEmployeeFilter) {
       subtitle += ` | Colaborador: ${employees[selectedEmployeeFilter]?.name || 'N/A'}`;
    }
    if (subtitle) {
      doc.text(subtitle, 14, 30);
    }
    
    const tableData = filteredVisits.map(visit => {
      const clientName = clients[visit.client_id]?.name || 'Cliente Removido';
      const empName = visit.employee_id ? (employees[visit.employee_id]?.name || 'Colaborador') : 'Administrador';
      const dateStr = visit.date ? new Date(visit.date).toLocaleString('pt-BR') : '-';
      const timing = extractVisitTiming(visit.location);
      const remoteInfo = extractRemoteSubmissionInfo(visit.location);
      const durationStr = timing
        ? `${formatCleaningDuration(timing.durationMinutes)} (${formatTimeHHMM(timing.arrivedAt)} - ${formatTimeHHMM(timing.finishedAt)})${timing.finishedRemotely ? ' [Baixa fora do local]' : ''}`
        : remoteInfo?.noGpsStayDetected
        ? `Fora do local (${formatDistanceShort(remoteInfo.finishDistanceMeters)}) - Sem GPS no imóvel`
        : '-';
      
      return [
        dateStr,
        clientName,
        empName,
        durationStr,
        visit.notes || ''
      ];
    });

    autoTable(doc, {
      startY: subtitle ? 35 : 30,
      head: [['Data/Hora', 'Cliente', 'Colaborador', 'Tempo Limpeza', 'Observações']],
      body: tableData,
      theme: 'grid',
      headStyles: { fillColor: [30, 58, 138] }, // This uses bg-primary approximately
      styles: { fontSize: 8.5 }
    });

    doc.save('relatorio_visitas.pdf');
  };

  if (loading) {
    return <GenericPageSkeleton rows={5} />;
  }

  return (
    <div className="max-w-7xl mx-auto pb-12 space-y-6">
      <div className="rs-card overflow-hidden">
        <div className="h-1.5 bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED]" />
        <div className="p-5 sm:p-6 flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shadow-xs shrink-0">
              <History size={22} />
            </div>
            <div>
              <h1 className="text-xl sm:text-2xl font-bold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight">Histórico Geral de Visitas</h1>
              <p className="text-sm text-[#6B6782] dark:text-[#A89EC0]">Consulte atendimentos realizados, fotos e gere relatórios em PDF</p>
            </div>
          </div>
          
          <div className="flex items-center gap-2.5 w-full md:w-auto justify-end">
            <button
              onClick={() => fetchData(true)}
              disabled={isRefreshing}
              className="flex items-center justify-center bg-white dark:bg-[#1E1631] border border-[#D8D0E8] dark:border-[#342754] text-[#5B21B6] dark:text-[#D8B4FE] px-4 py-2 rounded-lg hover:bg-[#F5F0FF] dark:hover:bg-[#2A1D47] transition-all shrink-0 font-semibold text-sm disabled:opacity-60 cursor-pointer"
              title="Atualizar lista de visitas"
            >
              <RefreshCw size={16} className={`mr-2 text-[#6B21A8] dark:text-[#C084FC] ${isRefreshing ? 'animate-spin' : ''}`} />
              {isRefreshing ? 'Atualizando...' : 'Atualizar'}
            </button>
            
            <button
              onClick={handleGenerateReport}
              className="flex items-center bg-[#6B21A8] text-white px-4 py-2 rounded-lg hover:bg-[#581C87] transition-colors shrink-0 font-semibold text-sm shadow-xs"
            >
              <Download size={17} className="mr-2" />
              Gerar Relatório (PDF)
            </button>
          </div>
        </div>
      </div>

      <div className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(46,11,92,0.05)] border border-[#E6E2F0] p-5 sm:p-6 flex flex-col md:flex-row gap-4 items-end">
        <div className="flex-1 w-full">
          <label className="block text-xs font-bold uppercase tracking-wider text-[#6B6782] mb-1.5">Data Inicial</label>
          <input
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm text-[#1E1B2E] focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
          />
        </div>
        <div className="flex-1 w-full">
          <label className="block text-xs font-bold uppercase tracking-wider text-[#6B6782] mb-1.5">Data Final</label>
          <input
            type="date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm text-[#1E1B2E] focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
          />
        </div>
        
        {(isAdmin || isManager) && (
          <div className="flex-1 w-full">
            <label className="block text-xs font-bold uppercase tracking-wider text-[#6B6782] mb-1.5">Colaborador</label>
            <select
              value={selectedEmployeeFilter}
              onChange={(e) => setSelectedEmployeeFilter(e.target.value)}
              className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm text-[#1E1B2E] focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none bg-white"
            >
              <option value="">Todos</option>
              {Object.values(employees).map((emp: any) => (
                <option key={emp.id} value={emp.id}>{emp.name}</option>
              ))}
            </select>
          </div>
        )}
      </div>

      {cleaningTimeSummary.timedCount > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="bg-white rounded-2xl border border-[#E6E2F0] p-4 shadow-[0_1px_3px_rgba(46,11,92,0.05)] flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center justify-center shrink-0">
              <Clock size={19} />
            </div>
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#6B6782]">Tempo Médio / Limpeza</p>
              <p className="text-lg font-black text-[#1E1B2E] tabular-nums">
                {formatCleaningDuration(cleaningTimeSummary.avgMinutes)}
              </p>
            </div>
          </div>

          <div className="bg-white rounded-2xl border border-[#E6E2F0] p-4 shadow-[0_1px_3px_rgba(46,11,92,0.05)] flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-[#F5F0FF] text-[#6B21A8] border border-[#E9D5FF] flex items-center justify-center shrink-0">
              <MapPin size={19} />
            </div>
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#6B6782]">Visitas Cronometradas</p>
              <p className="text-lg font-black text-[#1E1B2E] tabular-nums">
                {cleaningTimeSummary.timedCount}{' '}
                <span className="text-xs font-semibold text-[#6B6782]">
                  ({cleaningTimeSummary.gpsDetectedCount} por GPS)
                </span>
              </p>
            </div>
          </div>

          <div className="bg-white rounded-2xl border border-[#E6E2F0] p-4 shadow-[0_1px_3px_rgba(46,11,92,0.05)] flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-sky-50 text-sky-700 border border-sky-200 flex items-center justify-center shrink-0">
              <History size={19} />
            </div>
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#6B6782]">Tempo Total em Campo</p>
              <p className="text-lg font-black text-[#1E1B2E] tabular-nums">
                {formatCleaningDuration(cleaningTimeSummary.totalMinutes)}
              </p>
            </div>
          </div>
        </div>
      )}

      <div className="bg-white rounded-2xl shadow-[0_1px_3px_rgba(46,11,92,0.05)] border border-[#E6E2F0] overflow-hidden">
        {filteredVisits.length === 0 ? (
          <div className="p-10 text-center text-[#6B6782]">
            Nenhuma visita encontrada para os filtros selecionados.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-[#FAF9FC] text-[#6B6782] text-xs uppercase tracking-wider border-b border-[#EFEBF7]">
                  <th className="p-4 font-bold">Data/Hora</th>
                  <th className="p-4 font-bold">Cliente</th>
                  <th className="p-4 font-bold">Colaborador</th>
                  <th className="p-4 font-bold">Tempo de Limpeza</th>
                  <th className="p-4 font-bold">Observações</th>
                  <th className="p-4 font-bold">Anexos</th>
                  {(isAdmin || isManager) && <th className="p-4 font-bold text-right">Ações</th>}
                </tr>
              </thead>
              <tbody>
                {filteredVisits.map((visit) => {
                  const clientName = clients[visit.client_id]?.name || 'Cliente Removido';
                  const empName = visit.employee_id ? (employees[visit.employee_id]?.name || 'Colaborador') : 'Administrador';
                  const parsedMulti = parseMultiPoolVisit(visit.notes, visit.photo_urls, visit.photo_url);
                  const labeledPhotos = getVisitPhotoLabels(visit.notes, visit.photo_urls, visit.photo_url);
                  const timing = extractVisitTiming(visit.location);
                  
                  return (
                    <tr key={visit.id} className="border-b border-[#EFEBF7] hover:bg-[#FAF8FF] transition-colors">
                      <td className="p-4 text-sm text-[#6B6782] whitespace-nowrap tabular-nums">
                        {visit.date ? new Date(visit.date).toLocaleString('pt-BR') : '-'}
                      </td>
                      <td className="p-4 font-semibold text-[#1E1B2E]">
                        <div className="flex items-center gap-2 flex-wrap">
                          {clients[visit.client_id] && (isAdmin || isManager) ? (
                            <Link to={`/clients/${visit.client_id}`} className="text-[#6B21A8] hover:underline">
                              {clientName}
                            </Link>
                          ) : clientName}
                          {parsedMulti.isMultiPool && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#F3E8FF] text-[#6B21A8] text-[11px] font-bold">
                              <Droplets size={11} />
                              {parsedMulti.pools.length} piscinas
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="p-4 text-sm text-[#6B6782]">
                        {empName}
                      </td>
                      <td className="p-4 whitespace-nowrap">
                        {timing ? (
                          <div>
                            <span
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-extrabold bg-emerald-50 text-emerald-800 border border-emerald-200 tabular-nums"
                              title={`${getArrivalSourceLabel(timing.arrivalSource)}`}
                            >
                              <Clock size={12} className="text-emerald-600" />
                              {formatCleaningDuration(timing.durationMinutes)}
                            </span>
                            <div className="text-[11px] text-[#6B6782] mt-0.5 tabular-nums">
                              {formatTimeHHMM(timing.arrivedAt)} → {formatTimeHHMM(timing.finishedAt)}
                            </div>
                            {timing.finishedRemotely && (
                              <div
                                className="text-[10px] font-bold text-amber-700 mt-0.5"
                                title={
                                  timing.submittedAt
                                    ? `Relatório enviado às ${formatTimeHHMM(timing.submittedAt)} longe do cliente`
                                    : 'Relatório enviado longe do imóvel'
                                }
                              >
                                Baixa fora do local
                                {timing.finishDistanceMeters
                                  ? ` (${formatDistanceShort(timing.finishDistanceMeters)})`
                                  : ''}
                                {timing.submittedAt ? ` às ${formatTimeHHMM(timing.submittedAt)}` : ''}
                              </div>
                            )}
                          </div>
                        ) : (() => {
                          const remoteInfo = extractRemoteSubmissionInfo(visit.location);
                          if (remoteInfo?.noGpsStayDetected) {
                            return (
                              <div>
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                                  <MapPin size={11} className="text-amber-600" />
                                  Fora do local
                                  {remoteInfo.finishDistanceMeters
                                    ? ` (${formatDistanceShort(remoteInfo.finishDistanceMeters)})`
                                    : ''}
                                </span>
                                <div className="text-[10px] text-amber-700 mt-0.5">
                                  Sem passagem GPS no imóvel
                                </div>
                              </div>
                            );
                          }
                          return <span className="text-xs text-slate-400">—</span>;
                        })()}
                      </td>
                      <td className="p-4 text-sm text-gray-700 max-w-sm">
                        <div className="flex items-center gap-2">
                          <span className="truncate" title={visit.notes}>
                            {parsedMulti.isMultiPool
                              ? parsedMulti.pools.map((p) => p.poolName).join(' · ')
                              : visit.notes}
                          </span>
                          <button
                            type="button"
                            onClick={() => setViewingVisitDetails(visit)}
                            className="shrink-0 inline-flex items-center gap-1 text-xs font-semibold text-[#6B21A8] bg-[#F5F0FF] hover:bg-[#E9D5FF] px-2 py-1 rounded-md transition-colors cursor-pointer"
                            title="Ver relatório completo"
                          >
                            <Eye size={12} />
                            Detalhes
                          </button>
                        </div>
                      </td>
                      <td className="p-4">
                        <div className="flex gap-1.5 flex-wrap items-center">
                          {labeledPhotos.map((item, index) => (
                            <button
                              key={index}
                              type="button"
                              onClick={() => setFullscreenImage(item.url)}
                              className="text-xs bg-gray-200 hover:bg-gray-300 px-2 py-1 rounded text-gray-800 transition-colors cursor-pointer"
                            >
                              {item.label}
                            </button>
                          ))}
                          {isAdmin && visit.location && (
                            <button 
                              type="button"
                              onClick={() => {
                                let lat, lng;
                                if (typeof visit.location === 'object') {
                                    lat = visit.location.lat;
                                    lng = visit.location.lng;
                                } else if (typeof visit.location === 'string') {
                                    const parts = visit.location.split(',');
                                    lat = parseFloat(parts[0]);
                                    lng = parseFloat(parts[1]);
                                }
                                if(lat && lng) openMap({ lat, lng });
                              }}
                              className="text-xs font-semibold text-[#6B21A8] bg-[#F3E8FF] px-2.5 py-1 rounded-lg hover:bg-[#E9D5FF] flex items-center transition-colors border-none cursor-pointer"
                            >
                              <MapPin size={12} className="mr-1" /> Mapa
                            </button>
                          )}
                        </div>
                      </td>
                      {(isAdmin || isManager) && (
                        <td className="p-4 text-right">
                          <div className="flex justify-end gap-2">
                             <button
                               onClick={() => handleEditClick(visit)}
                               className="text-[#6B21A8] hover:text-[#581C87] p-2 rounded-lg hover:bg-[#F5F0FF] transition-colors"
                               title="Editar Visita"
                             >
                               <Edit size={18} />
                             </button>
                             <button
                               onClick={() => handleDeleteVisitClick(visit.id)}
                               className="text-red-500 hover:text-red-700 p-2 rounded-lg hover:bg-red-50 transition-colors"
                               title="Excluir Visita"
                             >
                               <Trash2 size={18} />
                             </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {viewingVisitDetails && (() => {
        const parsedMulti = parseMultiPoolVisit(
          viewingVisitDetails.notes,
          viewingVisitDetails.photo_urls,
          viewingVisitDetails.photo_url
        );
        const detailClientName = clients[viewingVisitDetails.client_id]?.name || 'Cliente';
        const detailEmpName = viewingVisitDetails.employee_id
          ? employees[viewingVisitDetails.employee_id]?.name || 'Colaborador'
          : 'Administrador';

        return (
          <div className="fixed inset-0 bg-black/60 z-[70] flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl shadow-2xl border border-[#E6E2F0] w-full max-w-2xl max-h-[88vh] overflow-hidden flex flex-col">
              <div className="h-1.5 bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED] shrink-0" />
              <div className="px-6 py-4 border-b border-[#EFEBF7] flex items-start justify-between gap-3 shrink-0">
                <div>
                  <h3 className="text-lg font-extrabold text-[#1E1B2E]">
                    Relatório da Visita — {detailClientName}
                  </h3>
                  <p className="text-xs text-[#6B6782] mt-0.5">
                    {viewingVisitDetails.date ? new Date(viewingVisitDetails.date).toLocaleString('pt-BR') : '-'} · Técnico: <strong className="text-[#1E1B2E]">{detailEmpName}</strong>
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setViewingVisitDetails(null)}
                  className="p-1.5 text-[#6B6782] hover:text-[#1E1B2E] hover:bg-[#F5F4F9] rounded-lg cursor-pointer"
                >
                  <X size={18} />
                </button>
              </div>
              <div className="p-6 overflow-y-auto space-y-4 flex-1">
                {(() => {
                  const detailTiming = extractVisitTiming(viewingVisitDetails.location);
                  const detailRemote = extractRemoteSubmissionInfo(viewingVisitDetails.location);
                  if (!detailTiming && !detailRemote) return null;
                  if (!detailTiming && detailRemote?.noGpsStayDetected) {
                    return (
                      <div className="rounded-xl border border-amber-200 bg-amber-50/90 p-3.5 flex items-center gap-2.5">
                        <div className="w-9 h-9 rounded-lg bg-amber-500 text-white flex items-center justify-center shrink-0">
                          <MapPin size={17} />
                        </div>
                        <div>
                          <p className="text-xs font-extrabold text-amber-950">
                            Baixa enviada fora do local do cliente
                            {detailRemote.finishDistanceMeters
                              ? ` (${formatDistanceShort(detailRemote.finishDistanceMeters)} de distância)`
                              : ''}
                          </p>
                          <p className="text-[11px] text-amber-800">
                            Nenhuma permanência GPS foi detectada no imóvel hoje para calcular o tempo de limpeza.
                            {detailRemote.submittedAt
                              ? ` Envio às ${formatTimeHHMM(detailRemote.submittedAt)}.`
                              : ''}
                          </p>
                        </div>
                      </div>
                    );
                  }
                  if (!detailTiming) return null;
                  return (
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 p-3.5 flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5">
                        <div className="w-9 h-9 rounded-lg bg-emerald-600 text-white flex items-center justify-center shrink-0">
                          <Clock size={17} />
                        </div>
                        <div>
                          <p className="text-xs font-extrabold text-emerald-950">
                            Tempo Total de Limpeza: {formatCleaningDuration(detailTiming.durationMinutes)}
                          </p>
                          <p className="text-[11px] text-emerald-800">
                            Chegada (GPS): <strong>{formatTimeHHMM(detailTiming.arrivedAt)}</strong> · Término (Foto):{' '}
                            <strong>{formatTimeHHMM(detailTiming.finishedAt)}</strong> ·{' '}
                            {getArrivalSourceLabel(detailTiming.arrivalSource)}
                            {detailTiming.arrivalDistanceMeters !== null &&
                            detailTiming.arrivalDistanceMeters !== undefined
                              ? ` (${detailTiming.arrivalDistanceMeters}m do imóvel)`
                              : ''}
                          </p>
                          {detailTiming.finishedRemotely && (
                            <p className="text-[11px] font-semibold text-amber-800 mt-1">
                              Baixa enviada longe do cliente
                              {detailTiming.finishDistanceMeters
                                ? ` (${formatDistanceShort(detailTiming.finishDistanceMeters)})`
                                : ''}
                              {detailTiming.submittedAt
                                ? ` às ${formatTimeHHMM(detailTiming.submittedAt)}`
                                : ''}
                              {' — '}chegada registrada pelo GPS e término pelo horário da foto.
                            </p>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })()}
                {parsedMulti.prefixNote && (
                  <p className="text-xs font-semibold text-[#5B21B6] bg-[#F5F0FF] px-3 py-2 rounded-lg border border-[#E6DCF8]">
                    {parsedMulti.prefixNote}
                  </p>
                )}
                {parsedMulti.pools.map((pool) => (
                  <div
                    key={pool.poolIndex}
                    className="rounded-xl border border-[#DDD6EB] bg-[#FAF9FC] overflow-hidden"
                  >
                    {parsedMulti.isMultiPool && (
                      <div className="px-4 py-2.5 bg-[#F5F0FF] border-b border-[#EFEBF7] flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="w-6 h-6 rounded-lg bg-[#6B21A8] text-white text-xs font-extrabold flex items-center justify-center">
                            {pool.poolIndex}
                          </span>
                          <span className="text-sm font-extrabold text-[#2E0B5C]">{pool.poolName}</span>
                        </div>
                        {pool.photos.length > 0 && (
                          <span className="inline-flex items-center gap-1 text-xs font-bold text-[#6B21A8]">
                            <Camera size={12} />
                            {pool.photos.length} {pool.photos.length === 1 ? 'foto' : 'fotos'}
                          </span>
                        )}
                      </div>
                    )}
                    <div className="p-4 space-y-3">
                      {pool.mainNotes && (
                        <p className="text-sm text-[#1E1B2E] whitespace-pre-wrap bg-white p-3 rounded-lg border border-[#E6E2F0]">
                          {pool.mainNotes}
                        </p>
                      )}
                      {pool.tarefas.length > 0 && (
                        <div>
                          <h4 className="text-[11px] font-bold uppercase tracking-wider text-[#6B21A8] mb-1.5">
                            Serviços Executados
                          </h4>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                            {pool.tarefas.map((t, idx) => (
                              <div key={idx} className="flex items-center gap-1.5 text-xs text-[#1E1B2E]">
                                <CheckCircle size={13} className="text-emerald-600 shrink-0" />
                                <span>{t}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                      {pool.parametros.length > 0 && (
                        <div>
                          <h4 className="text-[11px] font-bold uppercase tracking-wider text-[#6B21A8] mb-1.5">
                            Parâmetros da Água
                          </h4>
                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                            {pool.parametros.map((p, idx) => (
                              <div key={idx} className="bg-white p-2 rounded-lg border border-[#E6E2F0]">
                                <span className="block text-[10px] font-semibold text-[#6B6782]">{p.label}</span>
                                <span className="block text-sm font-bold text-[#6B21A8]">{p.value}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                      {pool.produtos.length > 0 && (
                        <div>
                          <h4 className="text-[11px] font-bold uppercase tracking-wider text-[#6B21A8] mb-1.5">
                            Produtos Utilizados
                          </h4>
                          <div className="flex flex-wrap gap-1.5">
                            {pool.produtos.map((prod, idx) => (
                              <span
                                key={idx}
                                className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[#F3E8FF] text-[#6B21A8] border border-[#E9D5FF]"
                              >
                                {prod}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                      {pool.photos.length > 0 && (
                        <div>
                          <h4 className="text-[11px] font-bold uppercase tracking-wider text-[#6B21A8] mb-1.5">
                            {parsedMulti.isMultiPool ? `Fotos — ${pool.poolName}` : 'Fotos do Atendimento'}
                          </h4>
                          <div className="flex gap-2.5 overflow-x-auto pb-1">
                            {pool.photos.map((photo, idx) => (
                              <button
                                key={idx}
                                type="button"
                                onClick={() => setFullscreenImage(photo)}
                                className="relative shrink-0 rounded-xl overflow-hidden border border-[#E6E2F0] cursor-pointer"
                              >
                                <img
                                  src={photo}
                                  alt={`${pool.poolName} - Foto ${idx + 1}`}
                                  className="w-28 h-28 object-cover hover:opacity-90 transition-opacity"
                                />
                                <span className="absolute bottom-1 left-1 bg-black/70 text-white text-[10px] font-bold px-1.5 py-0.5 rounded">
                                  Foto {idx + 1}
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
                {parsedMulti.unlinkedPhotos.length > 0 && (
                  <div className="flex gap-2.5 overflow-x-auto pb-1">
                    {parsedMulti.unlinkedPhotos.map((photo, idx) => (
                      <img
                        key={idx}
                        src={photo}
                        alt={`Foto adicional ${idx + 1}`}
                        onClick={() => setFullscreenImage(photo)}
                        className="w-28 h-28 object-cover rounded-xl border border-[#E6E2F0] cursor-pointer"
                      />
                    ))}
                  </div>
                )}
              </div>
              <div className="px-6 py-3.5 border-t border-[#EFEBF7] flex justify-end shrink-0">
                <button
                  type="button"
                  onClick={() => setViewingVisitDetails(null)}
                  className="px-4 py-2 bg-[#6B21A8] text-white rounded-lg text-sm font-semibold hover:bg-[#581C87] cursor-pointer"
                >
                  Fechar
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {fullscreenImage && (
        <div className="fixed inset-0 bg-black/90 z-[100] flex items-center justify-center p-4">
          <button 
            onClick={() => setFullscreenImage(null)}
            className="absolute top-4 right-4 text-white hover:text-gray-300 p-2"
          >
            <X size={32} />
          </button>
          <img 
            src={fullscreenImage} 
            alt="Foto" 
            className="max-w-full max-h-[85vh] object-contain"
          />
        </div>
      )}

      {editingVisit && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-lg w-full max-w-md p-6">
            <h3 className="text-xl font-bold text-gray-900 mb-4">Editar Visita</h3>
            
            <div className="mb-4">
               <label className="block text-sm font-medium text-gray-700 mb-1">Data e Hora</label>
               <input
                 type="datetime-local"
                 value={editDate}
                 onChange={e => setEditDate(e.target.value)}
                 className="w-full px-3 py-2 border border-gray-300 rounded focus:ring-primary focus:border-primary outline-none"
               />
            </div>

            <div className="mb-6">
               <label className="block text-sm font-medium text-gray-700 mb-1">Observações</label>
               <textarea
                 value={editNotes}
                 onChange={e => setEditNotes(e.target.value)}
                 rows={4}
                 className="w-full px-3 py-2 border border-gray-300 rounded focus:ring-primary focus:border-primary outline-none resize-none"
               ></textarea>
            </div>

            <div className="flex justify-end gap-3">
              <button
                onClick={() => setEditingVisit(null)}
                className="px-4 py-2 text-gray-700 hover:bg-gray-100 rounded-lg transition-colors font-medium border border-gray-300"
              >
                Cancelar
              </button>
              <button
                onClick={handeSaveEdit}
                disabled={isUpdating}
                className="px-4 py-2 bg-primary text-white rounded-lg hover:bg-primary-dark transition-colors font-medium disabled:opacity-50"
              >
                {isUpdating ? 'Salvando...' : 'Salvar Alterações'}
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteModalOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-xl p-6 max-w-sm w-full">
            <h3 className="text-lg font-bold text-gray-900 mb-2">Excluir Visita</h3>
            <p className="text-gray-600 mb-6">Tem certeza que deseja excluir esta visita permanentemente?</p>
            <div className="flex justify-end space-x-3">
              <button
                onClick={() => setDeleteModalOpen(false)}
                className="px-4 py-2 text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"
              >
                Cancelar
              </button>
              <button
                onClick={confirmDeleteVisit}
                className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors"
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

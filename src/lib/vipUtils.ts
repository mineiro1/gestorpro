/**
 * Utilitário compartilhado de classificação VIP de Clientes (RS Piscinas).
 * Utiliza exatamente os mesmos critérios do Dashboard administrativo.
 */

export type VipTier = 'diamond' | 'gold' | 'silver';

export interface ClientVipTierInfo {
  tier: VipTier;
  tierLabel: 'VIP Diamante' | 'VIP Ouro' | 'VIP Prata';
}

/**
 * Avalia se o cliente é elegível ao programa VIP e retorna apenas a classificação
 * (VIP Diamante, VIP Ouro ou VIP Prata), sem expor pontuação numérica.
 */
export function evaluateClientVipTier(
  client: any,
  payments: any[],
  customStartDate?: string
): ClientVipTierInfo | null {
  if (!client || client.active === false) {
    return null;
  }

  // Verifica se o cliente possui mensalidade em atraso
  const dueDateStr = client.due_date || client.dueDate;
  let isDelayed = false;
  if (dueDateStr && typeof dueDateStr === 'string') {
    const datePart = dueDateStr.split('T')[0];
    const parts = datePart.split('-').map(Number);
    if (parts.length === 3 && !parts.some((n) => Number.isNaN(n))) {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const due = new Date(parts[0], parts[1] - 1, parts[2]);
      due.setHours(0, 0, 0, 0);
      isDelayed = due.getTime() < today.getTime();
    }
  }

  // Clientes VIP priorizam pontualidade e fidelidade (sem débitos em atraso)
  if (isDelayed) {
    return null;
  }

  const currentPrice = Number(client.monthly_price ?? client.monthly_fee ?? 0);
  if (currentPrice <= 0) {
    return null;
  }

  const rawStartDate = customStartDate || client.created_at || new Date().toISOString();
  const startDate = new Date(rawStartDate);
  const now = new Date();
  const totalMonths = Math.max(
    1,
    (now.getFullYear() - startDate.getFullYear()) * 12 + (now.getMonth() - startDate.getMonth())
  );

  const paymentsCount = Array.isArray(payments) ? payments.length : 0;

  // 1. Pontualidade e Antecipação (até 55 pontos)
  let punctualityScore = 35;
  punctualityScore += Math.min(15, paymentsCount * 2);
  if (paymentsCount > 0 && !isDelayed) {
    punctualityScore += 5;
  }
  punctualityScore = Math.min(55, punctualityScore);

  // 2. Tempo de Parceria / Fidelidade (até 25 pontos)
  let timeScore = 12;
  if (totalMonths >= 24) timeScore = 25;
  else if (totalMonths >= 18) timeScore = 22;
  else if (totalMonths >= 12) timeScore = 19;
  else if (totalMonths >= 6) timeScore = 16;
  else if (totalMonths >= 3) timeScore = 14;

  // 3. Ticket Mensal (até 20 pontos)
  let ticketScore = 10;
  if (currentPrice >= 400) ticketScore = 20;
  else if (currentPrice >= 300) ticketScore = 16;
  else if (currentPrice >= 200) ticketScore = 12;

  const vipScore = Math.min(100, Math.round(timeScore + punctualityScore + ticketScore));

  if (vipScore >= 80 || (totalMonths >= 18 && vipScore >= 70)) {
    return {
      tier: 'diamond',
      tierLabel: 'VIP Diamante',
    };
  }

  if (vipScore >= 60 || (totalMonths >= 9 && vipScore >= 55)) {
    return {
      tier: 'gold',
      tierLabel: 'VIP Ouro',
    };
  }

  return {
    tier: 'silver',
    tierLabel: 'VIP Prata',
  };
}

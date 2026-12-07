export type TenantRentStatus = 'paid' | 'partial' | 'overdue' | 'upcoming';

export interface RentChargeItem {
  tenant_id: string;
  due_date: string;
  period_month: string;
  amount_ngwee: number;
}

export interface ComputedTenantStatus {
  status: TenantRentStatus;
  daysOverdue: number;
  dueToday: boolean;
  oldestUnpaidDueDate: string | null;
  rentBalanceNgwee: number;
  depositBalanceNgwee: number;
  totalBalanceNgwee: number;
}

export function getLusakaToday(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lusaka',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const d = parts.find((p) => p.type === 'day')?.value;
  return `${y}-${m}-${d}`;
}

export function diffDaysIso(laterIso: string, earlierIso: string): number {
  const [y1, m1, d1] = laterIso.split('-').map(Number);
  const [y2, m2, d2] = earlierIso.split('-').map(Number);
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.floor((t1 - t2) / 86_400_000);
}

/**
 * Allocates total confirmed rent payments across charges oldest-first (FIFO)
 * to determine status ('paid' | 'partial' | 'overdue' | 'upcoming') and exact days overdue.
 */
export function computeTenantRentStatus(
  chargesAsc: RentChargeItem[],
  rentChargedNgwee: number,
  rentPaidNgwee: number,
  depositChargedNgwee: number,
  depositPaidNgwee: number,
  todayIso: string
): ComputedTenantStatus {
  const rentBalanceNgwee = rentChargedNgwee - rentPaidNgwee;
  const depositBalanceNgwee = depositChargedNgwee - depositPaidNgwee;
  const totalBalanceNgwee = rentBalanceNgwee + depositBalanceNgwee;

  if (rentBalanceNgwee <= 0 || chargesAsc.length === 0) {
    return {
      status: 'paid',
      daysOverdue: 0,
      dueToday: false,
      oldestUnpaidDueDate: null,
      rentBalanceNgwee,
      depositBalanceNgwee,
      totalBalanceNgwee,
    };
  }

  let remainingPaid = Math.max(0, rentPaidNgwee);
  let oldestUnpaid: { dueDate: string; covered: number; amount: number } | null = null;

  for (const ch of chargesAsc) {
    if (remainingPaid >= ch.amount_ngwee) {
      remainingPaid -= ch.amount_ngwee;
      continue;
    }
    oldestUnpaid = {
      dueDate: ch.due_date,
      covered: remainingPaid,
      amount: ch.amount_ngwee,
    };
    break;
  }

  if (!oldestUnpaid) {
    return {
      status: 'paid',
      daysOverdue: 0,
      dueToday: false,
      oldestUnpaidDueDate: null,
      rentBalanceNgwee,
      depositBalanceNgwee,
      totalBalanceNgwee,
    };
  }

  const daysPastDue = diffDaysIso(todayIso, oldestUnpaid.dueDate);

  if (daysPastDue <= 0) {
    // Charge is not overdue yet (either before or on its due_day)
    return {
      status: oldestUnpaid.covered > 0 ? 'partial' : 'upcoming',
      daysOverdue: 0,
      dueToday: daysPastDue === 0,
      oldestUnpaidDueDate: oldestUnpaid.dueDate,
      rentBalanceNgwee,
      depositBalanceNgwee,
      totalBalanceNgwee,
    };
  }

  return {
    status: oldestUnpaid.covered > 0 ? 'partial' : 'overdue',
    daysOverdue: daysPastDue,
    dueToday: false,
    oldestUnpaidDueDate: oldestUnpaid.dueDate,
    rentBalanceNgwee,
    depositBalanceNgwee,
    totalBalanceNgwee,
  };
}

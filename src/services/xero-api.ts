// Xero API Service for Cloudflare Workers

import type { XeroInvoice, XeroInvoiceSummary, XeroBankTransaction, XeroReport } from '../types/xero';

const XERO_API_BASE = 'https://api.xero.com/api.xro/2.0';

/**
 * Parse Xero date format to JavaScript Date
 * Xero returns dates in format: "/Date(1234567890000+0000)/" or "/Date(1234567890000)/"
 * Standard ISO format: "2024-01-15T00:00:00" also supported
 */
function parseXeroDate(dateStr: string | undefined | null): Date | null {
  if (!dateStr) return null;
  
  // Handle Xero format: "/Date(1234567890000+0000)/" or "/Date(1234567890000)/"
  if (typeof dateStr === 'string' && dateStr.includes('/Date(')) {
    const match = dateStr.match(/\/Date\((\d+)([+-]\d+)?\)\//);
    if (match) {
      const timestamp = parseInt(match[1]);
      return new Date(timestamp);
    }
  }
  
  // Handle standard ISO format or other standard formats
  const date = new Date(dateStr);
  return isNaN(date.getTime()) ? null : date;
}

export class XeroApiService {
  private accessToken: string;
  private tenantId: string;

  constructor(accessToken: string, tenantId: string) {
    this.accessToken = accessToken;
    this.tenantId = tenantId;
  }

  private async fetchXero(endpoint: string, params?: Record<string, string>) {
    const url = new URL(`${XERO_API_BASE}${endpoint}`);
    if (params) {
      Object.entries(params).forEach(([key, value]) => {
        url.searchParams.append(key, value);
      });
    }

    const response = await fetch(url.toString(), {
      headers: {
        'Authorization': `Bearer ${this.accessToken}`,
        'xero-tenant-id': this.tenantId,
        'Accept': 'application/json',
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Xero API error (${response.status}): ${error}`);
    }

    return response.json();
  }

  async getProfitAndLossReport(fromDate?: string, toDate?: string): Promise<XeroReport> {
    const params: Record<string, string> = {};
    if (fromDate) params.fromDate = fromDate;
    if (toDate) params.toDate = toDate;
    
    const data = await this.fetchXero('/Reports/ProfitAndLoss', params);
    return data.Reports?.[0] || data;
  }

  async getBalanceSheetReport(date?: string): Promise<XeroReport> {
    const params: Record<string, string> = {};
    if (date) params.date = date;
    
    const data = await this.fetchXero('/Reports/BalanceSheet', params);
    return data.Reports?.[0] || data;
  }

  async getInvoices(fromDate?: string, toDate?: string, status?: string): Promise<XeroInvoice[]> {
    const params: Record<string, string> = {};
    if (fromDate) params.fromDate = fromDate;
    if (toDate) params.toDate = toDate;
    if (status) params.Statuses = status;
    
    const data = await this.fetchXero('/Invoices', params);
    const invoices = data.Invoices || [];
    
    // Filter to only ACCREC (Accounts Receivable - what clients owe you)
    // Exclude ACCPAY (Accounts Payable - bills you pay)
    const receivableInvoices = invoices.filter((inv: XeroInvoice) => inv.Type === 'ACCREC');
    
    // Sort by date (newest first) using proper Xero date parsing
    return receivableInvoices.sort((a: XeroInvoice, b: XeroInvoice) => {
      const dateA = parseXeroDate(a.Date);
      const dateB = parseXeroDate(b.Date);
      const timeA = dateA ? dateA.getTime() : 0;
      const timeB = dateB ? dateB.getTime() : 0;
      return timeB - timeA; // Descending order (newest first)
    });
  }

  // v2.20.0 — every invoice for one contact, WITH line items (Xero only returns
  // line items on paged requests). 100 per page; capped at 20 pages.
  async getInvoicesForContact(contactId: string): Promise<XeroInvoice[]> {
    const out: XeroInvoice[] = [];
    for (let page = 1; page <= 20; page++) {
      const data = await this.fetchXero('/Invoices', { ContactIDs: contactId, page: String(page), includeArchived: 'true' });
      const batch = (data.Invoices || []).filter((inv: XeroInvoice) => inv.Type === 'ACCREC');
      out.push(...batch);
      if ((data.Invoices || []).length < 100) break;
    }
    return out;
  }

  // v2.25.0 — read-only list of quotes (needs accounting.transactions.read, already granted). Pages of 100.
  async getQuotes(): Promise<any[]> {
    const out: any[] = [];
    for (let page = 1; page <= 20; page++) {
      const data = await this.fetchXero('/Quotes', { page: String(page), order: 'Date DESC' });
      const batch = data.Quotes || [];
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  // v2.21.0 — receivable payments (cash in), newest pages first. Xero pages at 100.
  async getPayments(fromDate?: string): Promise<any[]> {
    const out: any[] = [];
    const params: Record<string, string> = { order: 'Date DESC' };
    if (fromDate) {
      const [y, m, d] = fromDate.split('-').map(Number);
      params.where = `Date >= DateTime(${y}, ${m}, ${d})`;
    }
    for (let page = 1; page <= 30; page++) {
      const data = await this.fetchXero('/Payments', { ...params, page: String(page) });
      const batch = data.Payments || [];
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  async getBankSummary(fromDate: string, toDate: string): Promise<any> {
    const data = await this.fetchXero('/Reports/BankSummary', { fromDate, toDate });
    return data.Reports?.[0] || data;
  }

  async getContact(contactId: string): Promise<any | null> {
    try {
      const data = await this.fetchXero(`/Contacts/${encodeURIComponent(contactId)}`);
      return data.Contacts?.[0] || null;
    } catch { return null; }
  }

  async getInvoiceSummary(): Promise<XeroInvoiceSummary> {
    const invoices = await this.getInvoices();
    
    let draftCount = 0;
    let draftAmount = 0;
    let awaitingCount = 0;
    let awaitingAmount = 0;
    let overdueCount = 0;
    let overdueAmount = 0;
    
    const now = new Date();
    
    for (const invoice of invoices) {
      const total = invoice.Total || 0;
      const amountDue = invoice.AmountDue || 0;
      
      if (invoice.Status === 'DRAFT') {
        draftCount++;
        draftAmount += total;
      } else if (invoice.Status === 'AUTHORISED' || invoice.Status === 'SUBMITTED') {
        awaitingCount++;
        awaitingAmount += amountDue;
        
        // Check if overdue using proper date parsing
        const dueDate = parseXeroDate(invoice.DueDate);
        if (dueDate && dueDate < now && amountDue > 0) {
          overdueCount++;
          overdueAmount += amountDue;
        }
      }
    }
    
    return {
      draftCount,
      draftAmount,
      awaitingCount,
      awaitingAmount,
      overdueCount,
      overdueAmount,
      totalInvoices: invoices.length,
    };
  }

  async getBankTransactions(fromDate?: string, toDate?: string): Promise<XeroBankTransaction[]> {
    const params: Record<string, string> = {};
    if (fromDate) params.fromDate = fromDate;
    if (toDate) params.toDate = toDate;
    
    const data = await this.fetchXero('/BankTransactions', params);
    const transactions = data.BankTransactions || [];
    
    // Sort by date descending (newest first)
    return transactions.sort((a: any, b: any) => {
      const dateA = parseXeroDate(a.Date);
      const dateB = parseXeroDate(b.Date);
      return dateB.getTime() - dateA.getTime();
    });
  }

  async getTrialBalance(date?: string): Promise<XeroReport> {
    const params: Record<string, string> = {};
    if (date) params.date = date;
    
    const data = await this.fetchXero('/Reports/TrialBalance', params);
    return data.Reports?.[0] || data;
  }

  async getBudgetSummary(): Promise<XeroReport> {
    const data = await this.fetchXero('/Reports/BudgetSummary');
    return data.Reports?.[0] || data;
  }

  async getClientsAwaitingPayment(): Promise<Array<{
    contactName: string;
    contactId: string;
    invoiceCount: number;
    totalOutstanding: number;
    averagePaymentDelay: number;
    totalPaid: number;
    invoices: XeroInvoice[];
  }>> {
    // Get all invoices for this contact (both AUTHORISED and PAID)
    const allInvoices = await this.getInvoices();
    
    // Group by contact
    const clientMap = new Map<string, {
      contactName: string;
      contactId: string;
      invoiceCount: number;
      totalOutstanding: number;
      averagePaymentDelay: number;
      totalPaid: number;
      invoices: XeroInvoice[];
      paidInvoices: XeroInvoice[];
    }>();
    
    const now = new Date();
    
    for (const invoice of allInvoices) {
      const contactId = invoice.Contact?.ContactID || 'unknown';
      const contactName = invoice.Contact?.Name || 'Unknown Contact';
      const amountDue = invoice.AmountDue || 0;
      const total = invoice.Total || 0;
      const amountPaid = invoice.AmountPaid || 0;
      
      if (!clientMap.has(contactId)) {
        clientMap.set(contactId, {
          contactName,
          contactId,
          invoiceCount: 0,
          totalOutstanding: 0,
          averagePaymentDelay: 0,
          totalPaid: 0,
          invoices: [],
          paidInvoices: [],
        });
      }
      
      const client = clientMap.get(contactId)!;
      
      // Track outstanding invoices
      if (invoice.Status === 'AUTHORISED' && amountDue > 0) {
        client.invoiceCount++;
        client.totalOutstanding += amountDue;
        client.invoices.push(invoice);
      }
      
      // Track paid amounts (from all invoices)
      if (amountPaid > 0) {
        client.totalPaid += amountPaid;
      }
      
      // Track paid invoices for delay calculation
      if (invoice.Status === 'PAID' && invoice.FullyPaidOnDate && invoice.DueDate) {
        client.paidInvoices.push(invoice);
      }
    }
    
    // Calculate average payment delay for each client
    for (const client of clientMap.values()) {
      if (client.paidInvoices.length > 0) {
        let totalDelay = 0;
        let validDelays = 0;
        
        for (const invoice of client.paidInvoices) {
          const paidDate = parseXeroDate(invoice.FullyPaidOnDate);
          const dueDate = parseXeroDate(invoice.DueDate);
          if (paidDate && dueDate) {
            const delayDays = Math.floor((paidDate.getTime() - dueDate.getTime()) / (1000 * 60 * 60 * 24));
            
            // Only count positive delays (late payments)
            if (delayDays > 0) {
              totalDelay += delayDays;
              validDelays++;
            }
          }
        }
        
        client.averagePaymentDelay = validDelays > 0 ? Math.round(totalDelay / validDelays) : 0;
      }
      
      // If no paid invoices, calculate delay from current outstanding invoices
      if (client.averagePaymentDelay === 0 && client.invoices.length > 0) {
        let totalDelay = 0;
        let validDelays = 0;
        
        for (const invoice of client.invoices) {
          const dueDate = parseXeroDate(invoice.DueDate);
          if (dueDate) {
            const delayDays = Math.floor((now.getTime() - dueDate.getTime()) / (1000 * 60 * 60 * 24));
            
            if (delayDays > 0) {
              totalDelay += delayDays;
              validDelays++;
            }
          }
        }
        
        client.averagePaymentDelay = validDelays > 0 ? Math.round(totalDelay / validDelays) : 0;
      }
      
      // Remove paidInvoices from the result (internal calculation only)
      delete (client as any).paidInvoices;
    }
    
    // Filter to only clients with outstanding invoices and sort by total outstanding (highest first)
    return Array.from(clientMap.values())
      .filter(client => client.invoiceCount > 0)
      .sort((a, b) => b.totalOutstanding - a.totalOutstanding);
  }

  async getInvoicesByAging(): Promise<{
    current: { count: number; total: number; invoices: XeroInvoice[] };
    aged: { count: number; total: number; invoices: XeroInvoice[] };
    critical: { count: number; total: number; invoices: XeroInvoice[] };
  }> {
    // Get all AUTHORISED invoices (awaiting payment)
    const invoices = await this.getInvoices(undefined, undefined, 'AUTHORISED');
    
    const now = new Date();
    const result = {
      current: { count: 0, total: 0, invoices: [] as XeroInvoice[] },
      aged: { count: 0, total: 0, invoices: [] as XeroInvoice[] },
      critical: { count: 0, total: 0, invoices: [] as XeroInvoice[] },
    };
    
    for (const invoice of invoices) {
      const amountDue = invoice.AmountDue || 0;
      if (amountDue <= 0) continue; // Skip paid invoices
      
      // Calculate days overdue from due date (more accurate for aging)
      // If no due date, fall back to invoice date
      const dueDate = parseXeroDate(invoice.DueDate) || parseXeroDate(invoice.Date);
      if (!dueDate) continue;
      
      const daysOld = Math.floor((now.getTime() - dueDate.getTime()) / (1000 * 60 * 60 * 24));
      
      if (daysOld < 100) {
        // CURRENT: 0-99 days old
        result.current.count++;
        result.current.total += amountDue;
        result.current.invoices.push(invoice);
      } else if (daysOld < 200) {
        // AGED: 100-199 days old
        result.aged.count++;
        result.aged.total += amountDue;
        result.aged.invoices.push(invoice);
      } else {
        // CRITICAL: 200+ days old (legal negotiation)
        result.critical.count++;
        result.critical.total += amountDue;
        result.critical.invoices.push(invoice);
      }
    }
    
    // Sort each group by date (newest first)
    const sortByDate = (a: XeroInvoice, b: XeroInvoice) => {
      const dateA = parseXeroDate(a.Date);
      const dateB = parseXeroDate(b.Date);
      const timeA = dateA ? dateA.getTime() : 0;
      const timeB = dateB ? dateB.getTime() : 0;
      return timeB - timeA; // Descending order (newest first)
    };
    
    result.current.invoices.sort(sortByDate);
    result.aged.invoices.sort(sortByDate);
    result.critical.invoices.sort(sortByDate);
    
    return result;
  }
}

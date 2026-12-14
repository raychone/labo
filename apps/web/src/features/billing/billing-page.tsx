import {
  Accordion,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DataTable,
  DateInput,
  ErrorState,
  LoadingState,
  Modal,
  Select,
  Tabs,
  TextInput,
  useToast,
  type DataTableColumn,
} from "@dental-lab/ui";
import {
  type BillingAdjustmentInput,
  formatMoneyMinor,
  type AmbiguousLegacyBillingRecord,
  type BillableWork,
  type BillingDocumentSummary,
  type BillingListQuery,
  type BillingOverview,
  type BillingStatementRow,
  type BillingStatementWorkRow,
  type ClinicBillingStatement,
  type DoctorBillingStatement,
  type BillingReceivableRow,
  type DocumentPaymentFilter,
  type MonthCloseArchiveSummary,
  type MonthEndRegistry,
  type PaymentMethod,
  type RecordPaymentInput,
} from "@dental-lab/shared";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router";

import { fetchPermissions } from "../auth/auth-api.js";
import { hasPermission } from "../users/users-api.js";
import { useSettings } from "../settings/settings-api.js";
import {
  downloadBillingDocumentPdf,
  billingQueryKeys,
  downloadClinicStatementPdf,
  downloadDoctorStatementPdf,
  downloadMonthRegistryPdf,
  useBillableWorks,
  useBillingDocuments,
  useBillingOverview,
  useClinicStatement,
  useCreateAndIssueInvoice,
  useCreateInvoice,
  useCreateStorno,
  useIssueDocument,
  useMonthRegistry,
  usePayments,
  useRecordPayment,
  useRecordBatchPayment,
  useReceivables,
  useDoctorStatement,
  closeMonthRegistry,
  fetchBillingDocument,
  fetchMonthRegistryArchives,
  fetchPdfBlob,
  downloadMonthRegistryCsv,
  recordDocumentShareAttempt,
  type BillingWorkspaceParams,
} from "./billing-api.js";
import { getErrorMessage } from "../../lib/form-utils.js";
import { fetchClinic, fetchClinicOptions, fetchDoctor, fetchDoctorOptions } from "../clinics/clinics-api.js";
import { BillingArchivePage } from "./billing-archive-page.js";
import { BillingTabToolbar } from "./billing-tab-toolbar.js";
import "./billing-page.css";

const pageSize = 20;
type BillingTabId = "uninvoiced" | "invoices" | "storno" | "payments" | "receivables" | "statements" | "archive";
type StatementSource = "documents" | "works";
type AdjustmentScope = BillingAdjustmentInput["scope"];
type AdjustmentMode = BillingAdjustmentInput["mode"];

interface DraftAdjustmentFormState {
  readonly adjustments: readonly BillingAdjustmentInput[];
  readonly amount: string;
  readonly mode: AdjustmentMode;
  readonly patientName: string;
  readonly percentage: string;
  readonly scope: AdjustmentScope;
  readonly workOrderId: string;
}
const paymentFilterOptions: readonly { readonly label: string; readonly value: DocumentPaymentFilter }[] = [
  { label: "Toate", value: "ALL" },
  { label: "Neachitate", value: "UNPAID" },
  { label: "Parțial încasate", value: "PARTIALLY_PAID" },
  { label: "Achitate integral", value: "PAID" },
  { label: "Restante", value: "OUTSTANDING" },
  { label: "Scadente", value: "DUE" },
  { label: "Depășite", value: "OVERDUE" },
  { label: "Anulate", value: "CANCELLED" },
];

function createEmptyDraftAdjustmentFormState(): DraftAdjustmentFormState {
  return {
    adjustments: [],
    amount: "",
    mode: "PERCENTAGE",
    patientName: "",
    percentage: "",
    scope: "DOCUMENT",
    workOrderId: "",
  };
}

function parseDraftAdjustment(form: DraftAdjustmentFormState): BillingAdjustmentInput | null {
  const patientTarget =
    form.scope === "PATIENT" && form.patientName.trim().length > 0
      ? { patientName: form.patientName.trim() }
      : {};
  const workTarget =
    form.scope === "WORK" && form.workOrderId.trim().length > 0
      ? { workOrderId: form.workOrderId.trim() }
      : {};

  if (form.mode === "PERCENTAGE") {
    const percentage = Number(form.percentage.replace(",", "."));
    if (!Number.isFinite(percentage) || percentage <= 0) {
      return null;
    }
    return {
      mode: "PERCENTAGE",
      percentage,
      scope: form.scope,
      ...patientTarget,
      ...workTarget,
    };
  }

  const amount = Number(form.amount.replace(",", "."));
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }

  return {
    amountMinor: Math.round(amount * 100),
    mode: "FIXED",
    scope: form.scope,
    ...patientTarget,
    ...workTarget,
  };
}

function describeDraftAdjustment(adjustment: BillingAdjustmentInput): string {
  const target = adjustment.scope === "DOCUMENT"
    ? "Factură"
    : adjustment.scope === "PATIENT"
      ? `Pacient ${adjustment.patientName ?? "-"}`
      : `Lucrare ${adjustment.workOrderId ?? "-"}`;
  const value = adjustment.mode === "PERCENTAGE"
    ? `${adjustment.percentage ?? 0}%`
    : `${((adjustment.amountMinor ?? 0) / 100).toFixed(2)} lei`;
  return `${target} · ${value}`;
}

function previewAdjustedTotals(works: readonly BillableWork[], adjustments: readonly BillingAdjustmentInput[]) {
  const lines = works.map((work) => ({
    patientName: work.patientName,
    totalMinor: work.totalPriceMinor ?? 0,
    workOrderId: work.id,
  }));
  const subtotalMinor = lines.reduce((total, line) => total + line.totalMinor, 0);

  for (const adjustment of adjustments) {
    const indexes = lines.flatMap((line, index) => {
      if (adjustment.scope === "DOCUMENT") {
        return [index];
      }
      if (adjustment.scope === "PATIENT") {
        return line.patientName === adjustment.patientName ? [index] : [];
      }
      return line.workOrderId === adjustment.workOrderId ? [index] : [];
    });

    if (adjustment.mode === "PERCENTAGE") {
      const percentage = adjustment.percentage ?? 0;
      for (const index of indexes) {
        const line = lines[index];
        if (!line) {
          continue;
        }
        line.totalMinor -= Math.min(line.totalMinor, Math.round(line.totalMinor * (percentage / 100)));
      }
      continue;
    }

    const poolMinor = indexes.reduce((total, index) => total + (lines[index]?.totalMinor ?? 0), 0);
    let remainingMinor = Math.min(adjustment.amountMinor ?? 0, poolMinor);
    indexes.forEach((index, lineIndex) => {
      const line = lines[index];
      if (!line) {
        return;
      }
      const proportionalMinor = lineIndex === indexes.length - 1
        ? remainingMinor
        : Math.min(line.totalMinor, Math.floor(((adjustment.amountMinor ?? 0) * line.totalMinor) / Math.max(1, poolMinor)));
      const appliedMinor = Math.min(line.totalMinor, proportionalMinor, remainingMinor);
      line.totalMinor -= appliedMinor;
      remainingMinor -= appliedMinor;
    });
  }

  const totalMinor = lines.reduce((total, line) => total + line.totalMinor, 0);
  return { discountMinor: Math.max(0, subtotalMinor - totalMinor), subtotalMinor, totalMinor };
}

interface BillingPeriod {
  readonly month: number;
  readonly year: number;
}

function currentBillingPeriod(now = new Date()): BillingPeriod {
  return { month: now.getMonth() + 1, year: now.getFullYear() };
}

function shiftBillingPeriod(period: BillingPeriod, deltaMonths: number): BillingPeriod {
  const date = new Date(Date.UTC(period.year, period.month - 1 + deltaMonths, 1));
  return { month: date.getUTCMonth() + 1, year: date.getUTCFullYear() };
}

function monthRange(period: BillingPeriod): { readonly dateFrom: string; readonly dateTo: string } {
  const from = new Date(Date.UTC(period.year, period.month - 1, 1));
  const to = new Date(Date.UTC(period.year, period.month, 0));
  return { dateFrom: from.toISOString().slice(0, 10), dateTo: to.toISOString().slice(0, 10) };
}

function isBillingTabId(value: string | null): value is BillingTabId {
  return value === "uninvoiced"
    || value === "invoices"
    || value === "payments"
    || value === "storno"
    || value === "receivables"
    || value === "statements"
    || value === "archive";
}

function isDocumentPaymentFilter(value: string | null): value is DocumentPaymentFilter {
  return paymentFilterOptions.some((option) => option.value === value);
}

function formatKpiMoneyMinor(value: number, currency: string, locale = "ro-RO"): string {
  return new Intl.NumberFormat(locale, {
    currency,
    maximumFractionDigits: 0,
    minimumFractionDigits: 0,
    style: "currency",
  }).format(value / 100);
}

function formatMoneyInputMinor(value: number): string {
  return (value / 100).toFixed(2);
}

function readBillingPeriod(searchParams: URLSearchParams): BillingPeriod | null {
  const year = Number(searchParams.get("year"));
  const month = Number(searchParams.get("month"));
  if (!Number.isInteger(year) || !Number.isInteger(month) || year < 2000 || year > 2100 || month < 1 || month > 12) {
    return null;
  }
  return { month, year };
}

function formatBillingPeriod(period: BillingPeriod): string {
  return new Intl.DateTimeFormat("ro-RO", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(period.year, period.month - 1, 1)));
}

interface ManualPaymentFormState {
  readonly amount: string;
  readonly method: PaymentMethod;
  readonly notes: string;
  readonly paymentDate: string;
  readonly receiptDate: string;
  readonly receiptNumber: string;
  readonly reference: string;
}

function createEmptyPaymentForm(paymentDate: string): ManualPaymentFormState {
  return {
    amount: "",
    method: "BANK_TRANSFER",
    notes: "",
    paymentDate,
    receiptDate: "",
    receiptNumber: "",
    reference: "",
  };
}

function toRecordPaymentInput(form: ManualPaymentFormState): RecordPaymentInput | null {
  const normalizedAmount = Number.parseFloat(form.amount.replace(",", "."));
  if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
    return null;
  }

  return {
    amountMinor: Math.round(normalizedAmount * 100),
    method: form.method,
    notes: form.notes.trim() || null,
    paymentDate: form.paymentDate,
    receiptDate: form.receiptDate || null,
    receiptNumber: form.receiptNumber.trim() || null,
    reference: form.reference.trim() || null,
  };
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat("ro-RO", { dateStyle: "medium" }).format(new Date(value));
}

function formatCsvDate(value: string | null): string {
  if (!value) {
    return "";
  }
  return new Intl.DateTimeFormat("ro-RO", { day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date(value));
}

function BillingRowSelectionCheckbox({
  ariaLabel,
  checked,
  disabled = false,
  onChange,
}: {
  readonly ariaLabel: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onChange: () => void;
}): ReactNode {
  return (
    <span className="billing-page__row-selection-control">
      <input
        aria-label={ariaLabel}
        checked={checked}
        className="billing-page__row-selection-checkbox"
        disabled={disabled}
        onChange={onChange}
        type="checkbox"
      />
    </span>
  );
}

function toggleSelectedId(values: readonly string[], id: string): readonly string[] {
  return values.includes(id) ? values.filter((value) => value !== id) : [...values, id];
}

function selectAllIds(current: readonly string[], next: readonly string[]): readonly string[] {
  return current.length === next.length && current.every((value) => next.includes(value)) ? [] : next;
}

interface SerializedStatementWork {
  readonly baseUnitPriceMinor: number | null;
  readonly code: string;
  readonly createdAt: string;
  readonly doctorName: string;
  readonly id: string;
  readonly patientName: string;
  readonly patientReference: string | null;
  readonly quantity: number;
  readonly totalPriceMinor: number | null;
  readonly workCycleNumber: number | null;
  readonly workTypeName: string;
  readonly workTypeSymbol?: string;
}

function serializeStatementWorks(works: readonly BillableWork[]): string {
  return JSON.stringify(works.map((work) => ({
    baseUnitPriceMinor: work.baseUnitPriceMinor,
    code: work.code,
    createdAt: work.createdAt,
    doctorName: work.doctorName,
    id: work.id,
    patientName: work.patientName,
    patientReference: work.patientReference,
    quantity: work.quantity,
    totalPriceMinor: work.totalPriceMinor,
    workCycleNumber: work.workCycleNumber,
    workTypeName: work.workTypeName,
    ...(typeof work.workTypeSymbol === "string" ? { workTypeSymbol: work.workTypeSymbol } : {}),
  }) satisfies SerializedStatementWork));
}

function toCsv(rows: readonly Readonly<Record<string, string | number | null>>[]): string {
  const headers = Object.keys(rows[0] ?? {});
  const escape = (value: string | number | null) => {
    const text = String(value ?? "");
    const safeText = ["=", "+", "-", "@"].some((prefix) => text.trimStart().startsWith(prefix)) ? `'${text}` : text;
    return `"${safeText.replaceAll("\"", "\"\"")}"`;
  };
  return `\uFEFF${[headers.join(";"), ...rows.map((row) => headers.map((header) => escape(row[header] ?? null)).join(";"))].join("\r\n")}\r\n`;
}

function downloadCsv(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function toDocumentTypeLabel(type: BillingDocumentSummary["type"] | "INVOICE" | "PROFORMA"): string {
  return type === "INVOICE" ? "Factură" : "Proformă";
}

function toDocumentStatusLabel(document: BillingDocumentSummary): string {
  if (document.stornoDocumentId) {
    return "Stornată";
  }
  if (document.stornoOfDocumentId) {
    return "Storno emis";
  }

  const labels = {
    CANCELLED: "Anulat",
    DRAFT: "Draft",
    ISSUED: "Emis",
    PAID: "Achitat integral",
    PARTIALLY_PAID: "Parțial încasat",
  } as const satisfies Record<BillingDocumentSummary["status"], string>;

  return labels[document.status];
}

function toPaymentMethodLabel(method: PaymentMethod | string): string {
  const labels = {
    BANK_TRANSFER: "Transfer bancar",
    CARD: "Card",
    CASH: "Numerar",
    OTHER: "Altă metodă",
  } as const satisfies Record<PaymentMethod, string>;

  return method in labels ? labels[method as PaymentMethod] : "Altă metodă";
}

async function shareBillingDocument(billingDocument: BillingDocumentSummary, channel: "EMAIL" | "WHATSAPP" | "SHARE"): Promise<void> {
  const detail = await fetchBillingDocument(billingDocument.id);
  const number = billingDocument.formattedNumber ?? "documentul";
  const label = billingDocument.type === "INVOICE" ? "Factura" : "Proforma";
  const subject = `${label} ${number} este gata`;
  const message = `${label} ${number} este gata.`;
  const printUrl = `${window.location.origin}/billing/documents/${billingDocument.id}/print`;
  const recipient = detail.clinicSnapshot.email?.trim() ?? "";
  const phone = detail.clinicSnapshot.phone?.replace(/\D/g, "") ?? "";
  const { blob, filename } = await fetchPdfBlob(`/billing-documents/${billingDocument.id}/pdf`, `document-${billingDocument.id}.pdf`);
  const download = (): void => {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  };

  const auditRecipient = channel === "EMAIL" ? recipient : channel === "WHATSAPP" ? phone : "";
  await recordDocumentShareAttempt(billingDocument.id, { channel, ...(auditRecipient ? { recipient: auditRecipient } : {}) });
  if (channel === "EMAIL") {
    download();
    window.location.href = `mailto:${encodeURIComponent(recipient)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(`${message}\n\nPDF-ul a fost descărcat și poate fi atașat mesajului.\n${printUrl}`)}`;
  } else if (channel === "WHATSAPP") {
    download();
    window.open(`https://wa.me/${encodeURIComponent(phone)}?text=${encodeURIComponent(`${message}\n${printUrl}`)}`, "_blank", "noopener,noreferrer");
  } else if (typeof navigator.share === "function") {
    await navigator.share({ title: subject, text: message, url: printUrl });
  }
}

async function shareBillingDocuments(billingDocuments: readonly BillingDocumentSummary[], channel: "EMAIL" | "WHATSAPP" | "SHARE"): Promise<void> {
  if (billingDocuments.length === 1) {
    await shareBillingDocument(billingDocuments[0]!, channel);
    return;
  }
  if (billingDocuments.length === 0) return;
  const firstDetail = await fetchBillingDocument(billingDocuments[0]!.id);
  const recipient = firstDetail.clinicSnapshot.email?.trim() ?? "";
  const phone = firstDetail.clinicSnapshot.phone?.replace(/\D/g, "") ?? "";
  const auditRecipient = channel === "EMAIL" ? recipient : channel === "WHATSAPP" ? phone : "";
  const numbers = billingDocuments.map((document) => document.formattedNumber ?? "Draft");
  for (const document of billingDocuments) {
    const { blob, filename } = await fetchPdfBlob(`/billing-documents/${document.id}/pdf`, `document-${document.id}.pdf`);
    const url = URL.createObjectURL(blob);
    const link = window.document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
    await recordDocumentShareAttempt(document.id, { channel, ...(auditRecipient ? { recipient: auditRecipient } : {}) });
  }
  const subject = `${billingDocuments.length} facturi sunt gata`;
  const message = `Facturile ${numbers.join(", ")} sunt gata. PDF-urile au fost descărcate pentru atașare.`;
  if (channel === "EMAIL") {
    window.location.href = `mailto:${encodeURIComponent(recipient)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}`;
  } else if (channel === "WHATSAPP") {
    window.open(`https://wa.me/${encodeURIComponent(phone)}?text=${encodeURIComponent(message)}`, "_blank", "noopener,noreferrer");
  } else if (typeof navigator.share === "function") {
    await navigator.share({ title: subject, text: message });
  }
}

function toDocumentCsvRow(document: BillingDocumentSummary, currency: string): Readonly<Record<string, string | number | null>> {
  return {
    "Număr": document.formattedNumber,
    "Tip": document.type === "INVOICE" ? "Factură" : "Proformă",
    "Status": toDocumentStatusLabel(document),
    "Clinică": document.clinicName,
    "Data emiterii": formatCsvDate(document.issueDate),
    "Scadență": formatCsvDate(document.dueDate),
    "Lucrări": document.workCodes.join(", "),
    "Valoare totală": (document.totalMinor / 100).toFixed(2),
    "Încasat": (document.paidMinor / 100).toFixed(2),
    "Sold restant": (document.balanceMinor / 100).toFixed(2),
    "Monedă": currency,
  };
}

export function BillingPage(): ReactNode {
  const toast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const permissionsQuery = useQuery({ queryFn: fetchPermissions, queryKey: ["auth", "permissions"], retry: false });
  const canReadFinance = hasPermission(permissionsQuery.data, "finance.read");
  const canReadInvoices = hasPermission(permissionsQuery.data, "invoice.read");
  const canReadReports = hasPermission(permissionsQuery.data, "finance.read_reports");
  const canCreateInvoice = hasPermission(permissionsQuery.data, "invoice.create");
  const canRecordPayment = hasPermission(permissionsQuery.data, "finance.record_payment");
  const canUseBilling = canReadFinance || canReadInvoices || canCreateInvoice || canReadReports;
  const settingsQuery = useSettings(canUseBilling);
  const currency = settingsQuery.data?.currency ?? "RON";
  const locale = settingsQuery.data?.locale ?? "ro-RO";
  const activeCompanyLabel = settingsQuery.data ? `${settingsQuery.data.legalEntityCode} — ${settingsQuery.data.legalEntityDisplayName}` : "Firma activă";
  const urlPeriod = useMemo(() => readBillingPeriod(searchParams), [searchParams.toString()]);
  const selectedPeriod = useMemo(() => urlPeriod ?? currentBillingPeriod(), [urlPeriod]);
  const [range, setRange] = useState(() => monthRange(urlPeriod ?? currentBillingPeriod()));
  const [groupBy, setGroupBy] = useState("clinic");
  const [clinicFilter, setClinicFilter] = useState("");
  const [doctorFilter, setDoctorFilter] = useState("");
  const [paymentFilter, setPaymentFilter] = useState<DocumentPaymentFilter>(() => {
    const urlPaymentFilter = searchParams.get("paymentFilter");
    return isDocumentPaymentFilter(urlPaymentFilter) ? urlPaymentFilter : "ALL";
  });
  const [patientFilter, setPatientFilter] = useState("");
  const [workCodeFilter, setWorkCodeFilter] = useState("");
  const [search, setSearch] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [monthCloseOpen, setMonthCloseOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<BillingTabId>(() => {
    const urlTab = searchParams.get("tab");
    return isBillingTabId(urlTab) ? urlTab : "uninvoiced";
  });
  const [paymentForm, setPaymentForm] = useState<ManualPaymentFormState>(createEmptyPaymentForm(range.dateTo));
  const [selectedWorkIds, setSelectedWorkIds] = useState<readonly string[]>([]);
  const [selectedInvoiceIds, setSelectedInvoiceIds] = useState<readonly string[]>([]);
  const [selectedStornoIds, setSelectedStornoIds] = useState<readonly string[]>([]);
  const [selectedReceivableIds, setSelectedReceivableIds] = useState<readonly string[]>([]);
  const [selectedStatementDocumentIds, setSelectedStatementDocumentIds] = useState<readonly string[]>([]);
  const [isDraftReviewOpen, setIsDraftReviewOpen] = useState(false);
  const [draftAdjustmentForm, setDraftAdjustmentForm] = useState<DraftAdjustmentFormState>(createEmptyDraftAdjustmentFormState);
  const [statementScope, setStatementScope] = useState<"clinic" | "doctor">("clinic");
  const [clinicStatementId, setClinicStatementId] = useState("");
  const [doctorStatementId, setDoctorStatementId] = useState("");
  const [statementSource, setStatementSource] = useState<StatementSource>("documents");

  useEffect(() => {
    setSelectedWorkIds([]);
    setSelectedInvoiceIds([]);
    setSelectedStornoIds([]);
    setSelectedReceivableIds([]);
    setSelectedStatementDocumentIds([]);
    setIsDraftReviewOpen(false);
  }, [activeTab, clinicFilter, doctorFilter, patientFilter, paymentFilter, range.dateFrom, range.dateTo, search, settingsQuery.data?.legalEntityCode, workCodeFilter]);

  useEffect(() => {
    if (permissionsQuery.isLoading) {
      return;
    }
    const urlTab = searchParams.get("tab");
    const fallbackTab: BillingTabId = canReadReports && !canReadFinance && !canReadInvoices && !canCreateInvoice ? "archive" : "uninvoiced";
    const nextTab = isBillingTabId(urlTab) && (urlTab !== "archive" || canReadReports) ? urlTab : fallbackTab;
    setActiveTab((current) => current === nextTab ? current : nextTab);
  }, [canCreateInvoice, canReadFinance, canReadInvoices, canReadReports, permissionsQuery.isLoading, searchParams.toString()]);
  const monthRegistryParams = useMemo<BillingWorkspaceParams>(() => ({ ...monthRange(selectedPeriod), month: selectedPeriod.month, year: selectedPeriod.year }), [selectedPeriod]);
  const overviewParams: BillingWorkspaceParams = { ...range, groupBy, ...(clinicFilter ? { clinicId: clinicFilter } : {}), ...(doctorFilter ? { doctorId: doctorFilter } : {}), ...(search ? { search } : {}) };
  const billableParams: BillingWorkspaceParams = { ...range, search, uninvoicedOnly: true, ...(clinicFilter ? { clinicId: clinicFilter } : {}), ...(doctorFilter ? { doctorId: doctorFilter } : {}), ...(patientFilter ? { patient: patientFilter } : {}), ...(workCodeFilter ? { workCode: workCodeFilter } : {}) };
  const baseDocumentParams: BillingListQuery = {
    ...range,
    page: 1,
    pageSize,
    paymentFilter,
    sortBy: "createdAt",
    sortDirection: "desc",
    ...(clinicFilter ? { clinicId: clinicFilter } : {}),
    ...(doctorFilter ? { doctorId: doctorFilter } : {}),
    ...(patientFilter ? { patient: patientFilter } : {}),
    ...(search ? { search } : {}),
    ...(workCodeFilter ? { workCode: workCodeFilter } : {}),
  };
  const invoiceParams: BillingListQuery = { ...baseDocumentParams, type: "INVOICE" };
  const draftInvoiceParams: BillingListQuery = { ...baseDocumentParams, paymentFilter: "ALL", status: "DRAFT", type: "INVOICE" };
  const stornoParams: BillingListQuery = { ...baseDocumentParams, paymentFilter: "ALL", type: "INVOICE" };
  const receivablesParams: BillingListQuery = { ...baseDocumentParams, paymentFilter: paymentFilter === "ALL" ? "OUTSTANDING" : paymentFilter, type: "INVOICE" };
  const clinicOptionsQuery = useQuery({ enabled: canUseBilling, queryFn: fetchClinicOptions, queryKey: ["clinics", "options", "billing"], retry: false });
  const doctorOptionsQuery = useQuery({ enabled: canUseBilling, queryFn: () => fetchDoctorOptions(clinicFilter || undefined), queryKey: ["doctors", "options", "billing", clinicFilter], retry: false });
  const overviewQuery = useBillingOverview(overviewParams, canReadFinance);
  const monthCloseClinicOverviewQuery = useBillingOverview({ ...monthRegistryParams, groupBy: "clinic" }, canReadReports && monthCloseOpen);
  const monthCloseDoctorOverviewQuery = useBillingOverview({ ...monthRegistryParams, groupBy: "doctor" }, canReadReports && monthCloseOpen);
  const billableWorksQuery = useBillableWorks(billableParams, (canCreateInvoice || canReadReports) && (activeTab === "uninvoiced" || activeTab === "statements"));
  const draftInvoicesQuery = useBillingDocuments(draftInvoiceParams, canCreateInvoice && activeTab === "uninvoiced");
  const invoicesQuery = useBillingDocuments(invoiceParams, canReadInvoices && activeTab === "invoices");
  const statementInvoicesQuery = useBillingDocuments({ ...invoiceParams, pageSize: 100, paymentFilter: "ALL" }, canReadInvoices && activeTab === "statements");
  const stornoQuery = useBillingDocuments(stornoParams, canReadInvoices && activeTab === "storno");
  const paymentsQuery = usePayments(canReadFinance && activeTab === "payments");
  const receivablesQuery = useReceivables(receivablesParams, canReadReports && activeTab === "receivables");
  const monthRegistryQuery = useMonthRegistry(monthRegistryParams, canReadReports && monthCloseOpen);
  const monthArchivesQuery = useQuery<{ readonly items: readonly MonthCloseArchiveSummary[] }>({
    enabled: canReadReports && Boolean(settingsQuery.data?.legalEntityCode),
    queryFn: fetchMonthRegistryArchives,
    queryKey: billingQueryKeys.monthRegistryArchives(settingsQuery.data?.legalEntityCode ?? "loading"),
    retry: false,
  });
  const selectedArchive = (monthArchivesQuery.data?.items ?? []).find((archive) => archive.year === selectedPeriod.year && archive.month === selectedPeriod.month) ?? null;
  const closeMonthRegistryMutation = useMutation({
    mutationFn: () => closeMonthRegistry(monthRegistryParams),
    onSuccess: async () => {
      await Promise.all([
        monthRegistryQuery.refetch(),
        overviewQuery.refetch(),
        monthCloseClinicOverviewQuery.refetch(),
        monthCloseDoctorOverviewQuery.refetch(),
        monthArchivesQuery.refetch(),
      ]);
      setMonthCloseOpen(false);
      toast.showToast({ message: "Luna a fost arhivată.", variant: "success" });
    },
  });
  function updateSelectedPeriod(period: BillingPeriod): void {
    const next = new URLSearchParams(searchParams);
    next.set("year", String(period.year));
    next.set("month", String(period.month));
    setSearchParams(next, { replace: true });
    setRange(monthRange(period));
  }
  function updateActiveTab(tab: BillingTabId, nextFilter?: DocumentPaymentFilter): void {
    setActiveTab(tab);
    if (nextFilter) setPaymentFilter(nextFilter);
    const next = new URLSearchParams(searchParams);
    next.set("tab", tab);
    if (nextFilter) next.set("paymentFilter", nextFilter);
    setSearchParams(next, { replace: true });
  }
  const billableItemClinics = useMemo(() => {
    const items = billableWorksQuery.data?.items ?? [];
    const clinics = new Map<string, string>();
    for (const item of items) {
      if (item.clinicId) {
        clinics.set(item.clinicId, item.clinicName);
      }
    }
    return Array.from(clinics.entries()).map(([value, label]) => ({ label, value }));
  }, [billableWorksQuery.data?.items]);
  const billableItemDoctors = useMemo(() => {
    const items = billableWorksQuery.data?.items ?? [];
    const doctors = new Map<string, string>();
    for (const item of items) {
      if (item.doctorId) {
        doctors.set(item.doctorId, item.doctorName);
      }
    }
    return Array.from(doctors.entries()).map(([value, label]) => ({ label, value }));
  }, [billableWorksQuery.data?.items]);
  const statementItemClinics = useMemo(() => {
    const clinics = new Map(billableItemClinics.map((option) => [option.value, option.label]));
    for (const document of statementInvoicesQuery.data?.items ?? []) {
      clinics.set(document.clinicId, document.clinicName);
    }
    return Array.from(clinics.entries()).map(([value, label]) => ({ label, value }));
  }, [billableItemClinics, statementInvoicesQuery.data?.items]);
  useEffect(() => {
    if (statementScope === "clinic") {
      if (clinicStatementId !== "" && !statementItemClinics.some((clinic) => clinic.value === clinicStatementId)) {
        setClinicStatementId("");
      }
    }
    if (statementScope === "doctor") {
      if (doctorStatementId !== "" && !billableItemDoctors.some((doctor) => doctor.value === doctorStatementId)) {
        setDoctorStatementId("");
      }
    }
  }, [billableItemDoctors, clinicStatementId, doctorStatementId, statementItemClinics, statementScope]);
  useEffect(() => {
    setSelectedStatementDocumentIds([]);
  }, [clinicStatementId, doctorStatementId, range.dateFrom, range.dateTo, statementScope]);
  const clinicStatementParams = clinicStatementId
    ? { clinicId: clinicStatementId, dateFrom: range.dateFrom, dateTo: range.dateTo }
    : { dateFrom: range.dateFrom, dateTo: range.dateTo };
  const doctorStatementParams = doctorStatementId
    ? { dateFrom: range.dateFrom, dateTo: range.dateTo, doctorId: doctorStatementId }
    : { dateFrom: range.dateFrom, dateTo: range.dateTo };
  const clinicStatementQuery = useClinicStatement(clinicStatementParams, canReadReports && activeTab === "statements" && clinicStatementId !== "");
  const doctorStatementQuery = useDoctorStatement(doctorStatementParams, canReadReports && activeTab === "statements" && doctorStatementId !== "");
  const createInvoiceMutation = useCreateInvoice();
  const createAndIssueInvoiceMutation = useCreateAndIssueInvoice();
  const issueMutation = useIssueDocument();
  const recordPaymentMutation = useRecordPayment();
  const recordBatchPaymentMutation = useRecordBatchPayment();
  const createStornoMutation = useCreateStorno();

  const selectedWorks = useMemo(
    () => (billableWorksQuery.data?.items ?? []).filter((work) => selectedWorkIds.includes(work.id)),
    [billableWorksQuery.data?.items, selectedWorkIds],
  );
  const selectedReceivables = useMemo(
    () => (receivablesQuery.data?.items ?? []).filter((item) => selectedReceivableIds.includes(item.documentId)),
    [receivablesQuery.data?.items, selectedReceivableIds],
  );
  const selectedClinicId = selectedWorks[0]?.clinicId ?? null;
  const selectedTotal = selectedWorks.reduce((total, work) => total + (work.totalPriceMinor ?? 0), 0);
  const draftReviewTotals = previewAdjustedTotals(selectedWorks, draftAdjustmentForm.adjustments);
  const patientAdjustmentOptions = Array.from(new Set(selectedWorks.map((work) => work.patientName))).map((patientName) => ({ label: patientName, value: patientName }));
  const workAdjustmentOptions = selectedWorks.map((work) => ({ label: `${work.code} · ${work.patientName}`, value: work.id }));

  useEffect(() => {
    if (draftAdjustmentForm.scope === "PATIENT" && !patientAdjustmentOptions.some((option) => option.value === draftAdjustmentForm.patientName)) {
      setDraftAdjustmentForm((current) => ({ ...current, patientName: patientAdjustmentOptions[0]?.value ?? "" }));
    }
    if (draftAdjustmentForm.scope === "WORK" && !workAdjustmentOptions.some((option) => option.value === draftAdjustmentForm.workOrderId)) {
      setDraftAdjustmentForm((current) => ({ ...current, workOrderId: workAdjustmentOptions[0]?.value ?? "" }));
    }
  }, [draftAdjustmentForm.patientName, draftAdjustmentForm.scope, draftAdjustmentForm.workOrderId, patientAdjustmentOptions, workAdjustmentOptions]);

  function toggleWork(work: BillableWork): void {
    if (!work.isBillable) {
      return;
    }
    if (selectedClinicId && work.clinicId !== selectedClinicId && !selectedWorkIds.includes(work.id)) {
      toast.showToast({ message: "Selecția pentru un document trebuie să fie din aceeași clinică.", variant: "error" });
      return;
    }
    setSelectedWorkIds((current) => current.includes(work.id) ? current.filter((id) => id !== work.id) : [...current, work.id]);
  }


  async function createReviewedInvoiceDraft(): Promise<void> {
    try {
      await createInvoiceMutation.mutateAsync({
        adjustments: draftAdjustmentForm.adjustments,
        issueDate: range.dateTo,
        workOrderIds: selectedWorkIds,
      });
      setSelectedWorkIds([]);
      setDraftAdjustmentForm(createEmptyDraftAdjustmentFormState());
      setIsDraftReviewOpen(false);
      toast.showToast({ message: "Factura draft a fost creată cu valorile revizuite.", variant: "success" });
    } catch (error) {
      toast.showToast({ message: getErrorMessage(error), variant: "error" });
    }
  }

  function addDraftAdjustment(): void {
    const adjustment = parseDraftAdjustment(draftAdjustmentForm);
    if (!adjustment) {
      toast.showToast({ message: "Completează o ajustare validă.", variant: "error" });
      return;
    }
    if (adjustment.scope === "WORK" && !adjustment.workOrderId) {
      toast.showToast({ message: "Selectează o lucrare pentru ajustare.", variant: "error" });
      return;
    }
    if (adjustment.scope === "PATIENT" && !adjustment.patientName) {
      toast.showToast({ message: "Selectează un pacient pentru ajustare.", variant: "error" });
      return;
    }

    setDraftAdjustmentForm({
      ...createEmptyDraftAdjustmentFormState(),
      adjustments: [...draftAdjustmentForm.adjustments, adjustment],
    });
  }

  async function createAndIssueInvoice(): Promise<void> {
    try {
      await createAndIssueInvoiceMutation.mutateAsync({
        issueDate: range.dateTo,
        workOrderIds: selectedWorkIds,
      });
      setSelectedWorkIds([]);
      toast.showToast({ message: "Factura a fost emisă.", variant: "success" });
    } catch (error) {
      toast.showToast({ message: getErrorMessage(error), variant: "error" });
    }
  }

  async function recordPaymentForDocuments(documentIds: readonly string[]): Promise<void> {
    const input = toRecordPaymentInput(paymentForm);
    if (!input) {
      toast.showToast({ message: "Introdu o sumă încasată mai mare decât 0.", variant: "error" });
      return;
    }
    try {
      if (documentIds.length === 1) {
        await recordPaymentMutation.mutateAsync({ documentId: documentIds[0]!, input });
      } else {
        await recordBatchPaymentMutation.mutateAsync({ ...input, documentIds });
      }
      setPaymentForm(createEmptyPaymentForm(range.dateTo));
      setSelectedInvoiceIds([]);
      setSelectedReceivableIds([]);
      toast.showToast({ message: documentIds.length === 1 ? "Încasarea a fost înregistrată manual." : `Încasarea a fost repartizată pe ${documentIds.length} facturi.`, variant: "success" });
    } catch (error) {
      toast.showToast({ message: getErrorMessage(error), variant: "error" });
    }
  }

  async function issueInvoice(documentId: string): Promise<void> {
    try {
      await issueMutation.mutateAsync(documentId);
      setSelectedInvoiceIds([]);
      toast.showToast({ message: "Factura a fost emisă și este eligibilă pentru încasare.", variant: "success" });
    } catch (error) {
      toast.showToast({ message: getErrorMessage(error), variant: "error" });
    }
  }

  function toggleInvoice(document: BillingDocumentSummary): void {
    const selected = (invoicesQuery.data?.items ?? []).filter((item) => selectedInvoiceIds.includes(item.id));
    const first = selected[0];
    if (!selectedInvoiceIds.includes(document.id) && first && (first.clinicId !== document.clinicId || first.currency !== document.currency || first.legalEntityCode !== document.legalEntityCode)) {
      toast.showToast({ message: "Selectează facturi din aceeași clinică, firmă și monedă.", variant: "error" });
      return;
    }
    setSelectedInvoiceIds(toggleSelectedId(selectedInvoiceIds, document.id));
  }

  function toggleReceivable(document: BillingReceivableRow): void {
    const first = selectedReceivables[0];
    if (!selectedReceivableIds.includes(document.documentId) && first && (first.clinicName !== document.clinicName || first.currency !== document.currency)) {
      toast.showToast({ message: "Selectează facturi din aceeași clinică și monedă.", variant: "error" });
      return;
    }
    setSelectedReceivableIds(toggleSelectedId(selectedReceivableIds, document.documentId));
  }

  async function createStornoForDocument(documentId: string): Promise<void> {
    try {
      const storno = await createStornoMutation.mutateAsync(documentId);
      setSelectedStornoIds([]);
      toast.showToast({ message: `Storno ${storno.formattedNumber ?? ""} a fost creat.`, variant: "success" });
    } catch (error) {
      toast.showToast({ message: getErrorMessage(error), variant: "error" });
    }
  }

  async function exportStatementPdf(scope: "clinic" | "doctor", source: StatementSource = "documents", works: readonly BillableWork[] = []): Promise<void> {
    const downloadParams = {
      dateFrom: range.dateFrom,
      dateTo: range.dateTo,
      format: "a4",
      source,
      ...(scope === "clinic" && clinicStatementId ? { clinicId: clinicStatementId } : {}),
      ...(scope === "doctor" && doctorStatementId ? { doctorId: doctorStatementId } : {}),
      ...(source === "works" && works.length > 0 ? { workPayload: serializeStatementWorks(works) } : {}),
      ...(source === "documents" && selectedStatementDocumentIds.length > 0 ? { documentIds: selectedStatementDocumentIds.join(",") } : {}),
    };

    if (scope === "clinic") {
      await downloadClinicStatementPdf(downloadParams);
      return;
    }

    await downloadDoctorStatementPdf(downloadParams);
  }

  async function shareStatementPdf(scope: "clinic" | "doctor", source: StatementSource, channel: "EMAIL" | "WHATSAPP"): Promise<void> {
    const statement = scope === "clinic" ? clinicStatementQuery.data : doctorStatementQuery.data;
    const recipient = scope === "clinic" ? await fetchClinic(clinicStatementId) : await fetchDoctor(doctorStatementId);
    const params = {
      dateFrom: range.dateFrom,
      dateTo: range.dateTo,
      format: "a4",
      source,
      ...(scope === "clinic" ? { clinicId: clinicStatementId } : { doctorId: doctorStatementId }),
      ...(source === "documents" && selectedStatementDocumentIds.length > 0 ? { documentIds: selectedStatementDocumentIds.join(",") } : {}),
      ...(source === "works" && statement ? { workPayload: JSON.stringify(statement.uninvoicedWorks.map((work) => ({
        baseUnitPriceMinor: null,
        code: work.code,
        createdAt: work.createdAt,
        doctorName: work.doctorName,
        id: work.code,
        patientName: work.patientName,
        patientReference: null,
        quantity: 1,
        totalPriceMinor: work.totalPriceMinor,
        workCycleNumber: null,
        workTypeName: work.workTypeName,
        ...(typeof work.workTypeSymbol === "string" ? { workTypeSymbol: work.workTypeSymbol } : {}),
      }))) } : {}),
    };
    const path = scope === "clinic" ? "/billing/statements/clinic/pdf" : "/billing/statements/doctor/pdf";
    const { blob, filename } = await fetchPdfBlob(path, scope === "clinic" ? "nota-de-plata-clinica.pdf" : "nota-de-plata-medic.pdf", params);
    const download = (): void => {
      const url = URL.createObjectURL(blob);
      const link = window.document.createElement("a");
      link.href = url;
      link.download = filename;
      link.click();
      URL.revokeObjectURL(url);
    };
    const title = `Nota de plată ${scope === "clinic" ? "a clinicii" : "a medicului"} este gata`;
    const email = recipient.email?.trim() ?? "";
    const phone = recipient.phone?.replace(/\D/g, "") ?? "";
    if (channel === "EMAIL") {
      download();
      window.location.href = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(title)}&body=${encodeURIComponent(`${title}.\n\nPDF-ul cu antet a fost descărcat și poate fi atașat mesajului.`)}`;
    } else {
      download();
      window.open(`https://wa.me/${encodeURIComponent(phone)}?text=${encodeURIComponent(`${title}.`)}`, "_blank", "noopener,noreferrer");
    }
  }

  async function exportMonthRegistryPdf(): Promise<void> {
    const periodRange = monthRange(selectedPeriod);
    await downloadMonthRegistryPdf({
      dateFrom: periodRange.dateFrom,
      dateTo: periodRange.dateTo,
      month: selectedPeriod.month,
      year: selectedPeriod.year,
    });
  }

  async function exportMonthRegistryCsv(): Promise<void> {
    try {
      downloadCsv(`registru-lunar-facturare-${selectedPeriod.year}-${String(selectedPeriod.month).padStart(2, "0")}.csv`, await downloadMonthRegistryCsv(monthRegistryParams));
    } catch (error) {
      toast.showToast({ message: getErrorMessage(error), variant: "error" });
    }
  }

  if (!canUseBilling && !permissionsQuery.isLoading) {
    return <main className="billing-page"><ErrorState title="Acces refuzat" description="Nu ai permisiuni pentru facturare." /></main>;
  }

  return (
    <main className="billing-page">
      <section className="billing-page__header">
        <div>
          <p className="billing-page__eyebrow">Workspace financiar</p>
          <h1>Facturare</h1>
          <p>{activeCompanyLabel}</p>
        </div>
        <div className="billing-page__period-actions">
          <div className="billing-page__period-selector" aria-label="Perioadă financiară">
            <Button aria-label="Luna anterioară" onClick={() => updateSelectedPeriod(shiftBillingPeriod(selectedPeriod, -1))} size="small" variant="outline">‹</Button>
            <strong>{formatBillingPeriod(selectedPeriod)}</strong>
            <Button aria-label="Luna următoare" onClick={() => updateSelectedPeriod(shiftBillingPeriod(selectedPeriod, 1))} size="small" variant="outline">›</Button>
          </div>
          {selectedArchive ? <span className="billing-page__archive-indicator">Lună arhivată</span> : null}
          {canReadReports ? <div className="billing-page__actions-menu">
            <Button aria-controls="billing-financial-actions" aria-expanded={actionsOpen} className="billing-page__actions-trigger" onClick={() => setActionsOpen((current) => !current)} size="small">Acțiuni</Button>
            {actionsOpen ? <div aria-label="Acțiuni financiare" id="billing-financial-actions" role="group">
              <Button onClick={() => void exportMonthRegistryCsv()} size="small" variant="secondary">Export registru CSV</Button>
              <Button onClick={() => void exportMonthRegistryPdf()} size="small" variant="secondary">Export PDF</Button>
              {!monthArchivesQuery.isLoading && !selectedArchive ? <Button onClick={() => { setActionsOpen(false); setMonthCloseOpen(true); }} size="small" variant="secondary">Închide și arhivează luna</Button> : null}
              <Button onClick={() => { setActionsOpen(false); updateActiveTab("archive"); }} size="small" variant="secondary">Deschide arhiva</Button>
            </div> : null}
          </div> : null}
        </div>
      </section>

      {overviewQuery.isLoading ? <LoadingState text="Se încarcă situația financiară" /> : null}
      {overviewQuery.error ? <ErrorState title="Situația nu poate fi încărcată" description={getErrorMessage(overviewQuery.error)} /> : null}
      {overviewQuery.data ? <OverviewCards overview={overviewQuery.data} currency={currency} locale={locale} onNavigate={updateActiveTab} /> : null}

      <section className="billing-page__filters-shell" aria-label="Filtre facturare">
        <div className="billing-page__quick-filters">
          <Select
            label="Clinică"
            onChange={(event) => { setClinicFilter(event.target.value); setDoctorFilter(""); }}
            options={[{ label: "Toate clinicile", value: "" }, ...(clinicOptionsQuery.data ?? []).map((clinic) => ({ label: clinic.name, value: clinic.id }))]}
            value={clinicFilter}
          />
          <Select
            label="Medic"
            onChange={(event) => setDoctorFilter(event.target.value)}
            options={[{ label: "Toți medicii", value: "" }, ...(doctorOptionsQuery.data ?? []).map((doctor) => ({ label: doctor.displayName, value: doctor.id }))]}
            value={doctorFilter}
          />
          <TextInput label="Căutare" placeholder="Pacient, lucrare, factură sau chitanță" type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
          <Button aria-expanded={filtersOpen} onClick={() => setFiltersOpen((current) => !current)} variant="secondary">Filtre avansate</Button>
        </div>
        {filtersOpen ? (
          <section className="billing-page__filters" aria-label="Filtre avansate facturare">
            <DateInput label="De la" value={range.dateFrom} onChange={(event) => setRange((current) => ({ ...current, dateFrom: event.target.value }))} />
            <DateInput label="Până la" value={range.dateTo} onChange={(event) => setRange((current) => ({ ...current, dateTo: event.target.value }))} />
            <TextInput label="Pacient" placeholder="Filtru pacient" value={patientFilter} onChange={(event) => setPatientFilter(event.target.value)} />
            <TextInput label="Cod lucrare" placeholder="WO-2026..." value={workCodeFilter} onChange={(event) => setWorkCodeFilter(event.target.value)} />
            <Select
              label="Status încasare"
              options={paymentFilterOptions}
              value={paymentFilter}
              onChange={(event) => setPaymentFilter(event.target.value as DocumentPaymentFilter)}
            />
            <Select
              label="Grupare"
              options={[
                { label: "Clinică", value: "clinic" },
                { label: "Medic", value: "doctor" },
                { label: "Zi", value: "day" },
                { label: "Lună", value: "month" },
                { label: "Pacient", value: "patient" },
                { label: "Status facturare", value: "billingStatus" },
                { label: "Status încasare", value: "paymentStatus" },
              ]}
              value={groupBy}
              onChange={(event) => setGroupBy(event.target.value)}
            />
          </section>
        ) : null}
      </section>
      <Tabs
        className="billing-page__workspace-tabs"
        onValueChange={(value) => updateActiveTab(isBillingTabId(value) ? value : "uninvoiced")}
        value={activeTab}
        tabs={[
          {
            id: "uninvoiced",
            label: "De facturat",
            content: (
              <BillableWorksTab
                canCreateInvoice={canCreateInvoice}
                currency={currency}
                draftError={draftInvoicesQuery.error}
                draftInvoices={draftInvoicesQuery.data?.items ?? []}
                isDraftLoading={draftInvoicesQuery.isLoading}
                isCreating={createInvoiceMutation.isPending || createAndIssueInvoiceMutation.isPending}
                isIssuingDraft={issueMutation.isPending}
                locale={locale}
                onCreateInvoice={() => void createAndIssueInvoice()}
                onIssueDraft={(documentId) => void issueInvoice(documentId)}
                onReviewInvoice={() => setIsDraftReviewOpen(true)}
                onExport={() => downloadCsv("lucrari-nefacturate.csv", toCsv((billableWorksQuery.data?.items ?? []).map((work) => ({
                  "Clinică": work.clinicName,
                  "Medic": work.doctorName,
                  "Pacient": work.patientName,
                  "Data intrare": formatDate(work.createdAt),
                  "Cod": work.code,
                  "Tip": work.workTypeName,
                  "Elemente": work.quantity,
                  "Facturare": work.isBillable ? "Nefacturat" : work.unavailableReason,
                  "Valoare": work.totalPriceMinor === null ? "" : (work.totalPriceMinor / 100).toFixed(2),
                  "Monedă": currency,
                }))))}
                onToggleWork={toggleWork}
                query={billableWorksQuery}
                selectedTotal={selectedTotal}
                selectedWorkIds={selectedWorkIds}
              />
            ),
          },
          {
            id: "invoices",
            label: "Facturi",
            content: (
              <DocumentsTab
                canRecordPayment={canRecordPayment}
                currency={currency}
                documents={(invoicesQuery.data?.items ?? []).filter((document) => document.status !== "DRAFT")}
                error={invoicesQuery.error}
                isLoading={invoicesQuery.isLoading}
                isMutating={issueMutation.isPending || recordPaymentMutation.isPending || recordBatchPaymentMutation.isPending}
                locale={locale}
                onExport={() => downloadCsv("facturi.csv", toCsv((invoicesQuery.data?.items ?? []).filter((document) => document.status !== "DRAFT").map((document) => toDocumentCsvRow(document, currency))))}
                onDownloadPdf={(documentId) => void downloadBillingDocumentPdf(documentId)}
                onShareDocuments={(documents, channel) => void shareBillingDocuments(documents, channel).catch((error) => {
                  toast.showToast({ message: getErrorMessage(error), variant: "error" });
                })}
                onOpenPreview={(documentId) => window.open(`/billing/documents/${documentId}/print`, "_blank", "noopener,noreferrer")}
                onRecordPaymentSelected={recordPaymentForDocuments}
                paymentForm={paymentForm}
                setPaymentForm={setPaymentForm}
                selectedDocumentIds={selectedInvoiceIds}
                onToggleDocument={toggleInvoice}
                selectionLabel="facturi"
              />
            ),
          },
          {
            id: "statements",
            label: "Note de plată",
            content: (
              <StatementsTab
                availableDocuments={(statementInvoicesQuery.data?.items ?? []).filter((document) => document.status !== "DRAFT" && document.status !== "CANCELLED")}
                clinicOptions={statementItemClinics}
                clinicStatement={clinicStatementQuery.data}
                doctorOptions={billableItemDoctors}
                doctorStatement={doctorStatementQuery.data}
                indexError={statementInvoicesQuery.error}
                isClinicLoading={clinicStatementQuery.isLoading}
                isDoctorLoading={doctorStatementQuery.isLoading}
                isIndexLoading={statementInvoicesQuery.isLoading}
                selectedClinicId={clinicStatementId}
                selectedDoctorId={doctorStatementId}
                onClinicChange={setClinicStatementId}
                onDoctorChange={setDoctorStatementId}
                onOpenPrint={(scope, source) => void exportStatementPdf(scope, source, selectedWorks)}
                onShare={(scope, source, channel) => void shareStatementPdf(scope, source, channel).catch((error) => {
                  toast.showToast({ message: getErrorMessage(error), variant: "error" });
                })}
                selectedDocumentIds={selectedStatementDocumentIds}
                onSelectionChange={setSelectedStatementDocumentIds}
                scope={statementScope}
                setScope={setStatementScope}
                source={statementSource}
                setSource={setStatementSource}
              />
            ),
          },
          {
            id: "payments",
            label: "Încasări",
            content: (
              <PaymentsTab
                currency={currency}
                isLoading={paymentsQuery.isLoading}
                locale={locale}
                onExport={() => downloadCsv("incasari.csv", toCsv((paymentsQuery.data?.items ?? []).map((payment) => ({
                  "Factură": payment.documentNumber,
                  "Data încasării": formatCsvDate(payment.paymentDate),
                  "Sumă": (payment.amountMinor / 100).toFixed(2),
                  "Monedă": payment.currency,
                  "Metodă": toPaymentMethodLabel(payment.method),
                  "Număr chitanță": payment.receiptNumber,
                  "Referință": payment.reference,
                }))))}
                payments={paymentsQuery.data?.items ?? []}
              />
            ),
          },
          {
            id: "receivables",
            label: "Restanțe",
            content: (
              <ReceivablesTab
                currency={currency}
                error={receivablesQuery.error}
                isLoading={receivablesQuery.isLoading}
                isMutating={recordPaymentMutation.isPending || recordBatchPaymentMutation.isPending}
                items={receivablesQuery.data?.items ?? []}
                locale={locale}
                onExport={() => downloadCsv("restante.csv", toCsv((receivablesQuery.data?.items ?? []).map((item) => ({
                  "Factură": item.documentNumber,
                  "Clinică": item.clinicName,
                  "Medici": item.doctorNames.join(", "),
                  "Pacienți": item.patientNames.join(", "),
                  "Lucrări": item.workCodes.join(", "),
                  "Data emiterii": formatCsvDate(item.issueDate),
                  "Scadență": formatCsvDate(item.dueDate),
                  "Zile întârziere": item.daysOverdue,
                  "Sold": (item.balanceMinor / 100).toFixed(2),
                  "Monedă": item.currency,
                }))))}
                onOpenSelected={(documentId) => window.open(`/billing/documents/${documentId}/print`, "_blank", "noopener,noreferrer")}
                onRecordPaymentSelected={recordPaymentForDocuments}
                onToggleDocument={toggleReceivable}
                paymentForm={paymentForm}
                setPaymentForm={setPaymentForm}
                selectedDocumentIds={selectedReceivableIds}
                selectedDocuments={selectedReceivables}
              />
            ),
          },
          {
            id: "storno",
            label: "Storno",
            content: (
              <StornoTab
                documents={stornoQuery.data?.items ?? []}
                error={stornoQuery.error}
                isLoading={stornoQuery.isLoading}
                isMutating={createStornoMutation.isPending}
                locale={locale}
                onCreateStorno={createStornoForDocument}
                onDownloadPdf={(documentId) => void downloadBillingDocumentPdf(documentId)}
                selectedDocumentIds={selectedStornoIds}
                onSelectionChange={setSelectedStornoIds}
              />
            ),
          },
          ...(canReadReports ? [{
            id: "archive",
            label: "Arhivă",
            content: activeTab === "archive" ? <BillingArchivePage embedded /> : null,
          }] : []),
        ]}
      />
      <Modal
        description={`${formatBillingPeriod(selectedPeriod)} · ${activeCompanyLabel}. Verifică registrul înainte de a salva arhiva financiară definitivă.`}
        isOpen={monthCloseOpen}
        onOpenChange={setMonthCloseOpen}
        size="xl"
        title="Închide și arhivează luna"
      >
        <MonthCloseTab
          clinicOverview={monthCloseClinicOverviewQuery.data}
          overview={overviewQuery.data}
          registry={monthRegistryQuery.data}
          currency={currency}
          locale={locale}
          doctorOverview={monthCloseDoctorOverviewQuery.data}
          isClosing={closeMonthRegistryMutation.isPending}
          monthLabel={formatBillingPeriod(selectedPeriod)}
          onExportRegistry={() => void exportMonthRegistryCsv()}
          onPrintRegistry={() => void exportMonthRegistryPdf()}
          onCloseRegistry={() => closeMonthRegistryMutation.mutate()}
        />
      </Modal>
      <Modal
        description={`Calculat ${formatMoneyMinor(draftReviewTotals.subtotalMinor, currency, locale)} · ajustări ${formatMoneyMinor(draftReviewTotals.discountMinor, currency, locale)} · final ${formatMoneyMinor(draftReviewTotals.totalMinor, currency, locale)}`}
        footer={<Button disabled={selectedWorkIds.length === 0 || createInvoiceMutation.isPending} isLoading={createInvoiceMutation.isPending} onClick={() => void createReviewedInvoiceDraft()}>Creează draftul revizuit</Button>}
        isOpen={isDraftReviewOpen}
        onOpenChange={(open) => {
          setIsDraftReviewOpen(open);
          if (!open) {
            setDraftAdjustmentForm(createEmptyDraftAdjustmentFormState());
          }
        }}
        title="Revizuiește valorile"
      >
        <section className="billing-page__payment-form" aria-label="Revizuiește valorile">
          <div className="billing-page__review-summary" aria-live="polite">
            <strong>{selectedWorkIds.length} lucrări selectate</strong>
            <span>Subtotal: {formatMoneyMinor(draftReviewTotals.subtotalMinor, currency, locale)}</span>
            <span>Ajustări: {formatMoneyMinor(draftReviewTotals.discountMinor, currency, locale)}</span>
            <strong>Total revizuit: {formatMoneyMinor(draftReviewTotals.totalMinor, currency, locale)}</strong>
          </div>
          <div>
            <h3>Ajustări comerciale</h3>
            <p>Ajustările modifică doar draftul comercial. Valorile de catalog și istoricul execuției rămân neschimbate.</p>
          </div>
          <Select
            label="Nivel ajustare"
            options={[
              { label: "Toată factura", value: "DOCUMENT" },
              { label: "Pacient", value: "PATIENT" },
              { label: "Lucrare", value: "WORK" },
            ]}
            value={draftAdjustmentForm.scope}
            onChange={(event) => setDraftAdjustmentForm((current) => ({ ...current, scope: event.target.value as AdjustmentScope }))}
          />
          {draftAdjustmentForm.scope === "PATIENT" ? <Select label="Pacient" options={patientAdjustmentOptions} placeholder="Selectează pacientul" value={draftAdjustmentForm.patientName} onChange={(event) => setDraftAdjustmentForm((current) => ({ ...current, patientName: event.target.value }))} /> : null}
          {draftAdjustmentForm.scope === "WORK" ? <Select label="Lucrare" options={workAdjustmentOptions} placeholder="Selectează lucrarea" value={draftAdjustmentForm.workOrderId} onChange={(event) => setDraftAdjustmentForm((current) => ({ ...current, workOrderId: event.target.value }))} /> : null}
          <Select
            label="Mod ajustare"
            options={[
              { label: "Procent", value: "PERCENTAGE" },
              { label: "Sumă fixă", value: "FIXED" },
            ]}
            value={draftAdjustmentForm.mode}
            onChange={(event) => setDraftAdjustmentForm((current) => ({ ...current, mode: event.target.value as AdjustmentMode }))}
          />
          {draftAdjustmentForm.mode === "PERCENTAGE"
            ? <TextInput inputMode="decimal" label="Procent" placeholder="10" value={draftAdjustmentForm.percentage} onChange={(event) => setDraftAdjustmentForm((current) => ({ ...current, percentage: event.target.value }))} />
            : <TextInput inputMode="decimal" label="Sumă fixă" placeholder="150.00" value={draftAdjustmentForm.amount} onChange={(event) => setDraftAdjustmentForm((current) => ({ ...current, amount: event.target.value }))} />}
          <Button onClick={addDraftAdjustment} variant="secondary">Adaugă ajustarea</Button>
          <div>
            <h3>Ajustări adăugate</h3>
            <p>{draftAdjustmentForm.adjustments.length === 0 ? "Nu există ajustări." : draftAdjustmentForm.adjustments.map(describeDraftAdjustment).join(" | ")}</p>
          </div>
        </section>
      </Modal>
    </main>
  );
}

// Aceste componente nu sunt taburi; KPI-urile rămân accesibile deasupra taburilor.
void OverviewTab;
void BillingGuideTab;

function OverviewCards({
  currency,
  locale,
  onNavigate,
  overview,
}: {
  readonly currency: string;
  readonly locale: string;
  readonly onNavigate: (tab: BillingTabId, nextFilter?: DocumentPaymentFilter) => void;
  readonly overview: BillingOverview;
}): ReactNode {
  const cards = [
    { label: "De facturat", meta: `${overview.uninvoicedWorkCount} lucrări`, tab: "uninvoiced", value: overview.uninvoicedMinor },
    { label: "Neachitat", meta: `${overview.unpaidInvoiceCount} facturi neachitate`, filter: "UNPAID", tab: "receivables", value: overview.unpaidOutstandingMinor ?? overview.outstandingMinor },
    { label: "Încasat", meta: `${overview.paidInvoiceCount} facturi achitate · total emis ${formatKpiMoneyMinor(overview.totalIssuedMinor, currency, locale)}`, tab: "payments", value: overview.paidMinor },
    { label: "Sold restant", meta: `${overview.unpaidInvoiceCount} neachitate · ${overview.partialInvoiceCount} parțiale`, filter: "OUTSTANDING", tab: "receivables", value: overview.outstandingMinor },
  ] as const;

  return (
    <section className="billing-page__cards" aria-label="Indicatori facturare">
      {cards.map((card) => (
          <button
            className="dl-kpi billing-page__kpi-card"
            key={card.label}
            onClick={() => onNavigate(card.tab, "filter" in card ? card.filter : undefined)}
            type="button"
          >
          <span className="billing-page__kpi-label">{card.label}</span>
          <strong className="billing-page__kpi-value">
            {formatKpiMoneyMinor(card.value, currency, locale)}
          </strong>
          <small className="billing-page__kpi-meta">{card.meta}</small>
        </button>
      ))}
    </section>
  );
}

function OverviewTab({
  ambiguousLegacy,
  currency,
  locale,
  onPrint,
  overview,
}: {
  readonly ambiguousLegacy: readonly AmbiguousLegacyBillingRecord[];
  readonly currency: string;
  readonly locale: string;
  readonly onPrint: () => void;
  readonly overview: BillingOverview | undefined;
}): ReactNode {
  if (!overview) {
    return <LoadingState text="Se încarcă prezentarea generală" />;
  }

  const columns: readonly DataTableColumn<AmbiguousLegacyBillingRecord>[] = [
    { id: "number", header: "Document", renderCell: (row) => row.documentNumber ?? "Legacy fără număr" },
    { id: "type", header: "Tip", renderCell: (row) => toDocumentTypeLabel(row.documentType) },
    { id: "clinic", header: "Clinică", renderCell: (row) => row.clinicName },
    { id: "works", header: "Lucrări", renderCell: (row) => row.workCodes.join(", ") || "-" },
    { id: "companies", header: "Firme pe linii", renderCell: (row) => row.lineCompanyCodes.join(", ") || "-" },
    { id: "total", header: "Total", align: "right", renderCell: (row) => formatMoneyMinor(row.totalMinor, currency, locale) },
  ];

  return (
    <section className="billing-page__tab">
      <div className="billing-page__toolbar">
        <p>Documentele legacy sunt doar pentru revizuire read-only. {overview.ambiguousLegacyCount} înregistrări necesită verificare.</p>
        <Button onClick={onPrint} variant="outline">Export PDF</Button>
      </div>
      <DataTable columns={columns} emptyMessage="Nu există documente legacy ambigue pentru firma activă." getRowKey={(row) => row.documentId} rows={ambiguousLegacy} />
    </section>
  );
}

function StatementsTab({
  availableDocuments,
  clinicOptions,
  clinicStatement,
  doctorOptions,
  doctorStatement,
  indexError,
  isClinicLoading,
  isDoctorLoading,
  isIndexLoading,
  onClinicChange,
  onDoctorChange,
  onOpenPrint,
  onShare,
  onSelectionChange,
  scope,
  source,
  selectedClinicId,
  selectedDocumentIds,
  selectedDoctorId,
  setScope,
  setSource,
}: {
  readonly availableDocuments: readonly BillingDocumentSummary[];
  readonly clinicOptions: readonly { readonly label: string; readonly value: string }[];
  readonly clinicStatement: ClinicBillingStatement | undefined;
  readonly doctorOptions: readonly { readonly label: string; readonly value: string }[];
  readonly doctorStatement: DoctorBillingStatement | undefined;
  readonly indexError: unknown;
  readonly isClinicLoading: boolean;
  readonly isDoctorLoading: boolean;
  readonly isIndexLoading: boolean;
  readonly onClinicChange: (value: string) => void;
  readonly onDoctorChange: (value: string) => void;
  readonly onOpenPrint: (scope: "clinic" | "doctor", source: StatementSource) => void;
  readonly onShare: (scope: "clinic" | "doctor", source: StatementSource, channel: "EMAIL" | "WHATSAPP") => void;
  readonly onSelectionChange: (ids: readonly string[]) => void;
  readonly scope: "clinic" | "doctor";
  readonly source: StatementSource;
  readonly selectedClinicId: string;
  readonly selectedDocumentIds: readonly string[];
  readonly selectedDoctorId: string;
  readonly setScope: (scope: "clinic" | "doctor") => void;
  readonly setSource: (source: StatementSource) => void;
}): ReactNode {
  const [clinicSearch, setClinicSearch] = useState("");
  const [doctorSearch, setDoctorSearch] = useState("");
  const statement = scope === "clinic" ? clinicStatement : doctorStatement;
  const selectedValue = scope === "clinic" ? selectedClinicId : selectedDoctorId;
  const isRecipientSelected = selectedValue !== "";
  const isLoading = isRecipientSelected
    ? (scope === "clinic" ? isClinicLoading : isDoctorLoading)
    : (scope === "clinic" && source === "documents" ? isIndexLoading : false);
  const emptyMessage = scope === "clinic" ? "Nu există clinică disponibilă pentru perioada curentă." : "Nu există medic disponibil pentru perioada curentă.";
  const documents = statement?.documents ?? [];
  const selectedDocuments = documents.filter((document) => selectedDocumentIds.includes(document.documentId));
  const selectedTotalMinor = selectedDocuments.reduce((total, document) => total + document.totalMinor, 0);
  const hasSelection = selectedDocumentIds.length > 0;
  const hasWorks = Boolean(statement?.uninvoicedWorks.length);
  const activeSource = source === "works" && hasWorks ? "works" : "documents";
  const filteredClinicOptions = clinicOptions.filter((option) => option.label.toLocaleLowerCase("ro-RO").includes(clinicSearch.trim().toLocaleLowerCase("ro-RO")));
  const filteredDoctorOptions = doctorOptions.filter((option) => option.label.toLocaleLowerCase("ro-RO").includes(doctorSearch.trim().toLocaleLowerCase("ro-RO")));

  return (
    <section className="billing-page__tab">
      <BillingTabToolbar
        actions={(
          <>
            <Button disabled={!statement} onClick={() => onOpenPrint(scope, activeSource)} variant="outline">
              {activeSource === "documents" && hasSelection ? "Exportă selecția PDF" : "Export PDF"}
            </Button>
            <Button disabled={!statement} onClick={() => onShare(scope, activeSource, "EMAIL")} variant="outline">Trimite email</Button>
            <Button disabled={!statement} onClick={() => onShare(scope, activeSource, "WHATSAPP")} variant="outline">Trimite WhatsApp</Button>
          </>
        )}
        ariaLabel="Toolbar note de plată"
        context={(
          <>
            <Button onClick={() => setScope("clinic")} size="small" variant={scope === "clinic" ? "primary" : "outline"}>Clinică</Button>
            <Button onClick={() => setScope("doctor")} size="small" variant={scope === "doctor" ? "primary" : "outline"}>Medic</Button>
            <Button onClick={() => setSource("documents")} size="small" variant={activeSource === "documents" ? "primary" : "outline"}>Documente emise</Button>
            <Button disabled={!hasWorks} onClick={() => setSource("works")} size="small" variant={activeSource === "works" ? "primary" : "outline"}>Lucrări nefacturate</Button>
            {hasSelection ? <Button onClick={() => onSelectionChange([])} size="small" variant="outline">Golește selecția</Button> : null}
          </>
        )}
      />
      <div className="billing-page__filters">
        <TextInput label="Caută clinica" placeholder="Nume clinică" value={clinicSearch} onChange={(event) => setClinicSearch(event.target.value)} />
        <TextInput label="Caută medicul" placeholder="Nume medic" value={doctorSearch} onChange={(event) => setDoctorSearch(event.target.value)} />
        {scope === "clinic" ? (
          <Select
            label="Clinică"
            options={[{ label: "Toate clinicile", value: "" }, ...filteredClinicOptions]}
            placeholder="Toate clinicile"
            value={selectedValue}
            onChange={(event) => onClinicChange(event.target.value)}
          />
        ) : (
          <Select
            label="Medic"
            options={[{ label: "Toți medicii", value: "" }, ...filteredDoctorOptions]}
            placeholder="Toți medicii"
            value={selectedValue}
            onChange={(event) => onDoctorChange(event.target.value)}
          />
        )}
      </div>
      {isLoading ? <LoadingState text="Se încarcă nota de plată" /> : null}
      {!isLoading && isRecipientSelected && !statement ? <ErrorState title="Nota de plată nu este disponibilă" description={emptyMessage} /> : null}
      {!isLoading && !isRecipientSelected && scope === "clinic" && activeSource === "documents" ? (
        <AvailablePaymentNotesTable
          documents={availableDocuments}
          error={indexError}
          onOpenClinic={onClinicChange}
        />
      ) : null}
      {!isLoading && !isRecipientSelected && (scope === "doctor" || activeSource === "works") ? (
        <p className="billing-page__readonly">Alege {scope === "clinic" ? "o clinică" : "un medic"} pentru a vedea nota detaliată.</p>
      ) : null}
      {statement ? (
        <StatementPreview
          activeSource={activeSource}
          onSelectionChange={onSelectionChange}
          statement={statement}
          selectedDocumentIds={selectedDocumentIds}
          selectedDocuments={selectedDocuments}
          selectedTotalMinor={selectedTotalMinor}
          scope={scope}
        />
      ) : null}
    </section>
  );
}

function AvailablePaymentNotesTable({
  documents,
  error,
  onOpenClinic,
}: {
  readonly documents: readonly BillingDocumentSummary[];
  readonly error: unknown;
  readonly onOpenClinic: (clinicId: string) => void;
}): ReactNode {
  const columns = useMemo<readonly DataTableColumn<BillingDocumentSummary>[]>(() => [
    { id: "number", header: "Document", renderCell: (document) => document.formattedNumber ?? "-" },
    { id: "clinic", header: "Clinică", renderCell: (document) => document.clinicName },
    { id: "issue", header: "Emis", renderCell: (document) => formatDate(document.issueDate) },
    { id: "works", header: "Lucrări", renderCell: (document) => document.workCodes.join(", ") || "-" },
    { id: "status", header: "Status", renderCell: (document) => toDocumentStatusLabel(document) },
    { id: "total", header: "Total", align: "right", renderCell: (document) => formatMoneyMinor(document.totalMinor, document.currency, "ro-RO") },
    { id: "balance", header: "Sold", align: "right", renderCell: (document) => formatMoneyMinor(document.balanceMinor, document.currency, "ro-RO") },
  ], []);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Note de plată</CardTitle>
        <CardDescription>Toate documentele emise din luna și firma active. Deschide o clinică pentru selecție și trimitere în lot.</CardDescription>
      </CardHeader>
      <CardContent>
        <DataTable
          columns={columns}
          emptyMessage="Nu există note de plată pentru luna și firma active."
          error={error ? getErrorMessage(error) : undefined}
          getRowKey={(document) => document.id}
          onRowAction={(document) => onOpenClinic(document.clinicId)}
          rowActionLabel="Deschide nota"
          rows={documents}
        />
      </CardContent>
    </Card>
  );
}

function StatementPreview({
  activeSource,
  onSelectionChange,
  scope,
  statement,
  selectedDocumentIds,
  selectedDocuments,
  selectedTotalMinor,
}: {
  readonly activeSource: StatementSource;
  readonly onSelectionChange: (ids: readonly string[]) => void;
  readonly scope: "clinic" | "doctor";
  readonly statement: ClinicBillingStatement | DoctorBillingStatement;
  readonly selectedDocumentIds: readonly string[];
  readonly selectedDocuments: readonly BillingStatementRow[];
  readonly selectedTotalMinor: number;
}): ReactNode {
  const recipientName = scope === "clinic"
    ? ("clinicName" in statement ? statement.clinicName : "")
    : ("doctorName" in statement ? statement.doctorName : "");
  const hasDocuments = statement.documents.length > 0;
  const effectiveDocuments = selectedDocumentIds.length > 0 ? selectedDocuments : statement.documents;
  const effectiveTotalMinor = selectedDocumentIds.length > 0 ? selectedTotalMinor : statement.totalMinor;
  const effectivePaidMinor = selectedDocumentIds.length > 0
    ? effectiveDocuments.reduce((total, row) => total + row.paidMinor, 0)
    : statement.paidMinor;
  const effectiveBalanceMinor = selectedDocumentIds.length > 0
    ? effectiveDocuments.reduce((total, row) => total + row.balanceMinor, 0)
    : statement.documents.reduce((total, row) => total + row.balanceMinor, 0);
  const hasSelection = selectedDocumentIds.length > 0;
  const hasWorks = statement.uninvoicedWorks.length > 0;
  return (
    <div className="billing-page__statement">
      <Card>
        <CardHeader>
          <CardTitle>{recipientName}</CardTitle>
          <CardDescription>{formatDate(statement.dateFrom)} - {formatDate(statement.dateTo)}</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="billing-page__registry-summary">
            <span>{hasSelection ? "Total selectat" : "Total"}: {formatMoneyMinor(effectiveTotalMinor, statement.currency, "ro-RO")}</span>
            <span>Încasat: {formatMoneyMinor(effectivePaidMinor, statement.currency, "ro-RO")}</span>
            <span>Sold restant: {formatMoneyMinor(effectiveBalanceMinor, statement.currency, "ro-RO")}</span>
            <span>Documente: {effectiveDocuments.length}</span>
          </div>
        </CardContent>
      </Card>
      {activeSource === "documents" ? (
        <Card>
          <CardHeader>
            <CardTitle>Documente incluse</CardTitle>
            <CardDescription>{effectiveDocuments.length} documente {hasSelection ? "selectate" : "din perioadă"}</CardDescription>
          </CardHeader>
          <CardContent>
            {hasDocuments ? (
              <SelectableStatementDocumentsTable
                currency={statement.currency}
                documents={statement.documents}
                onSelectionChange={onSelectionChange}
                selectedDocumentIds={selectedDocumentIds}
              />
            ) : <p className="billing-page__readonly">Nu există documente în perioada selectată.</p>}
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>Lucrări nefacturate</CardTitle>
            <CardDescription>{statement.uninvoicedWorks.length} lucrări</CardDescription>
          </CardHeader>
          <CardContent>
            {hasWorks ? <StatementWorksTable rows={statement.uninvoicedWorks} currency={statement.currency} /> : <p className="billing-page__readonly">Nu există lucrări nefacturate în perioada selectată.</p>}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function SelectableStatementDocumentsTable({
  currency,
  documents,
  onSelectionChange,
  selectedDocumentIds,
}: {
  readonly currency: string;
  readonly documents: readonly BillingStatementRow[];
  readonly onSelectionChange: (ids: readonly string[]) => void;
  readonly selectedDocumentIds: readonly string[];
}): ReactNode {
  const columns = useMemo<readonly DataTableColumn<BillingStatementRow>[]>(() => [
    { id: "select", header: "", align: "center", renderCell: (row) => <BillingRowSelectionCheckbox ariaLabel={`Selectează ${row.documentNumber ?? row.documentId}`} checked={selectedDocumentIds.includes(row.documentId)} onChange={() => onSelectionChange(toggleSelectedId(selectedDocumentIds, row.documentId))} /> },
    { id: "number", header: "Document", renderCell: (row) => row.documentNumber ?? "-" },
    { id: "type", header: "Tip", renderCell: (row) => toDocumentTypeLabel(row.documentType) },
    { id: "issue", header: "Emis", renderCell: (row) => formatDate(row.issueDate) },
    { id: "due", header: "Scadență", renderCell: (row) => row.dueDate ? formatDate(row.dueDate) : "-" },
    { id: "works", header: "Lucrări", renderCell: (row) => row.workCodes.join(", ") || "-" },
    { id: "total", header: "Total", align: "right", renderCell: (row) => formatMoneyMinor(row.totalMinor, currency, "ro-RO") },
    { id: "paid", header: "Încasat", align: "right", renderCell: (row) => formatMoneyMinor(row.paidMinor, currency, "ro-RO") },
    { id: "balance", header: "Sold", align: "right", renderCell: (row) => formatMoneyMinor(row.balanceMinor, currency, "ro-RO") },
  ], [currency, onSelectionChange, selectedDocumentIds]);

  return (
    <div className="billing-page__statement-selection">
      <div className="billing-page__toolbar billing-page__toolbar--tight">
        <Button onClick={() => onSelectionChange(selectAllIds(selectedDocumentIds, documents.map((document) => document.documentId)))} variant="secondary">
          {selectedDocumentIds.length === documents.length ? "Deselectează tot" : "Selectează tot"}
        </Button>
        <p className="billing-page__readonly">{selectedDocumentIds.length} documente selectate</p>
      </div>
      <DataTable columns={columns} emptyMessage="Nu există documente." getRowKey={(row) => row.documentId} rows={documents} />
    </div>
  );
}

function StatementWorksTable({ currency, rows }: { readonly currency: string; readonly rows: readonly BillingStatementWorkRow[] }): ReactNode {
  const columns = useMemo<readonly DataTableColumn<BillingStatementWorkRow>[]>(() => [
    { id: "code", header: "Cod", renderCell: (row) => row.code },
    { id: "createdAt", header: "Creat", renderCell: (row) => formatDate(row.createdAt) },
    { id: "patient", header: "Pacient", renderCell: (row) => row.patientName },
    { id: "clinic", header: "Clinică", renderCell: (row) => row.clinicName },
    { id: "doctor", header: "Medic", renderCell: (row) => row.doctorName },
    { id: "type", header: "Tip", renderCell: (row) => row.workTypeName },
    { id: "price", header: "Valoare", align: "right", renderCell: (row) => formatMoneyMinor(row.totalPriceMinor, currency, "ro-RO") },
  ], [currency]);

  return <DataTable columns={columns} emptyMessage="Nu există lucrări." getRowKey={(row) => row.code} rows={rows} />;
}

function BillableWorksTab({
  canCreateInvoice,
  currency,
  draftError,
  draftInvoices,
  isCreating,
  isDraftLoading,
  isIssuingDraft,
  locale,
  onCreateInvoice,
  onIssueDraft,
  onReviewInvoice,
  onExport,
  onToggleWork,
  query,
  selectedTotal,
  selectedWorkIds,
}: {
  readonly canCreateInvoice: boolean;
  readonly currency: string;
  readonly draftError: unknown;
  readonly draftInvoices: readonly BillingDocumentSummary[];
  readonly isCreating: boolean;
  readonly isDraftLoading: boolean;
  readonly isIssuingDraft: boolean;
  readonly locale: string;
  readonly onCreateInvoice: () => void;
  readonly onIssueDraft: (documentId: string) => void;
  readonly onReviewInvoice: () => void;
  readonly onExport: () => void;
  readonly onToggleWork: (work: BillableWork) => void;
  readonly query: ReturnType<typeof useBillableWorks>;
  readonly selectedTotal: number;
  readonly selectedWorkIds: readonly string[];
}): ReactNode {
  const columns = useMemo<readonly DataTableColumn<BillableWork>[]>(() => [
    { id: "select", header: "", align: "center", renderCell: (work) => <BillingRowSelectionCheckbox ariaLabel={`Selectează ${work.code}`} checked={selectedWorkIds.includes(work.id)} disabled={!work.isBillable} onChange={() => onToggleWork(work)} /> },
    { id: "clinic", header: "Clinică", renderCell: (work) => work.clinicName },
    { id: "doctor", header: "Medic", renderCell: (work) => work.doctorName },
    { id: "patient", header: "Pacient", renderCell: (work) => work.patientName },
    { id: "createdAt", header: "Data intrare", renderCell: (work) => formatDate(work.createdAt) },
    { id: "code", header: "Cod", renderCell: (work) => work.code },
    { id: "type", header: "Tip", renderCell: (work) => work.workTypeName },
    { id: "quantity", header: "Elemente", align: "right", renderCell: (work) => work.quantity },
    { id: "status", header: "Facturare", renderCell: (work) => work.isBillable ? "Nefacturat" : work.unavailableReason },
    { id: "total", header: "Valoare", align: "right", renderCell: (work) => work.totalPriceMinor === null ? "Restricționat" : formatMoneyMinor(work.totalPriceMinor, work.currency ?? currency, locale) },
  ], [currency, locale, onToggleWork, selectedWorkIds]);

  return (
    <section className="billing-page__tab">
      <BillingTabToolbar
        actions={(
          <>
            <Button onClick={onExport} variant="outline">Export CSV</Button>
            {canCreateInvoice ? <Button disabled={selectedWorkIds.length === 0 || isCreating} onClick={onReviewInvoice} variant="outline">Revizuiește valorile</Button> : null}
            {canCreateInvoice ? <Button disabled={selectedWorkIds.length === 0 || isCreating} onClick={onCreateInvoice}>Emite factură</Button> : null}
          </>
        )}
        ariaLabel="Toolbar de facturat"
        context={<p>{selectedWorkIds.length} lucrări selectate · {formatMoneyMinor(selectedTotal, currency, locale)}</p>}
      />
      <DataTable columns={columns} emptyMessage="Nu există lucrări nefacturate în perioada selectată." error={query.error ? getErrorMessage(query.error) : undefined} getRowKey={(work) => work.id} isLoading={query.isLoading} rows={query.data?.items ?? []} />
      <DraftInvoicesTable
        currency={currency}
        error={draftError}
        isIssuing={isIssuingDraft}
        isLoading={isDraftLoading}
        locale={locale}
        onIssue={onIssueDraft}
        rows={draftInvoices}
      />
    </section>
  );
}

function DraftInvoicesTable({
  currency,
  error,
  isIssuing,
  isLoading,
  locale,
  onIssue,
  rows,
}: {
  readonly currency: string;
  readonly error: unknown;
  readonly isIssuing: boolean;
  readonly isLoading: boolean;
  readonly locale: string;
  readonly onIssue: (documentId: string) => void;
  readonly rows: readonly BillingDocumentSummary[];
}): ReactNode {
  const columns = useMemo<readonly DataTableColumn<BillingDocumentSummary>[]>(() => [
    { id: "number", header: "Document", renderCell: () => "Draft factură" },
    { id: "clinic", header: "Clinică", renderCell: (document) => document.clinicName },
    { id: "works", header: "Lucrări", renderCell: (document) => document.workCodes.join(", ") || "-" },
    { id: "total", header: "Total", align: "right", renderCell: (document) => formatMoneyMinor(document.totalMinor, currency, locale) },
    { id: "issue", header: "Acțiune", renderCell: (document) => <Button disabled={isIssuing} isLoading={isIssuing} onClick={() => onIssue(document.id)} size="small">Emite factura</Button> },
  ], [currency, isIssuing, locale, onIssue]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Drafturi pregătite de emitere</CardTitle>
        <CardDescription>Drafturile rămân aici până le emiți. După emitere, factura va apărea în tabul „Facturi”.</CardDescription>
      </CardHeader>
      <CardContent>
        <DataTable columns={columns} emptyMessage="Nu există drafturi de factură." error={error ? getErrorMessage(error) : undefined} getRowKey={(document) => document.id} isLoading={isLoading} rows={rows} />
      </CardContent>
    </Card>
  );
}

function StornoTab({
  documents,
  error,
  isLoading,
  isMutating,
  locale,
  onCreateStorno,
  onDownloadPdf,
  onSelectionChange,
  selectedDocumentIds,
}: {
  readonly documents: readonly BillingDocumentSummary[];
  readonly error: unknown;
  readonly isLoading: boolean;
  readonly isMutating: boolean;
  readonly locale: string;
  readonly onCreateStorno: (documentId: string) => Promise<void>;
  readonly onDownloadPdf: (documentId: string) => void;
  readonly onSelectionChange: (ids: readonly string[]) => void;
  readonly selectedDocumentIds: readonly string[];
}): ReactNode {
  const eligibleDocuments = documents.filter((document) => (
    document.stornoOfDocumentId === null
    && document.stornoDocumentId === null
    && document.status !== "DRAFT"
    && document.status !== "CANCELLED"
  ));
  const selected = eligibleDocuments.find((document) => selectedDocumentIds.includes(document.id)) ?? null;
  const eligible = selected && selected.status !== "DRAFT" && selected.status !== "CANCELLED" && !selected.stornoDocumentId;
  const columns = useMemo<readonly DataTableColumn<BillingDocumentSummary>[]>(() => [
    { id: "select", header: "", align: "center", renderCell: (document) => <BillingRowSelectionCheckbox ariaLabel={`Selectează ${document.formattedNumber ?? document.id}`} checked={selectedDocumentIds.includes(document.id)} onChange={() => onSelectionChange(toggleSelectedId(selectedDocumentIds, document.id))} /> },
    { id: "number", header: "Factură", renderCell: (document) => document.formattedNumber ?? "-" },
    { id: "status", header: "Status", renderCell: (document) => toDocumentStatusLabel(document) },
    { id: "clinic", header: "Clinică", renderCell: (document) => document.clinicName },
    { id: "issueDate", header: "Data", renderCell: (document) => formatDate(document.issueDate) },
    { id: "total", header: "Total", align: "right", renderCell: (document) => formatMoneyMinor(document.totalMinor, document.currency, locale) },
    { id: "paid", header: "Plătit înainte", align: "right", renderCell: (document) => formatMoneyMinor(document.paidMinor, document.currency, locale) },
    { id: "storno", header: "Storno", renderCell: (document) => document.stornoDocumentId ? "Creat" : "Disponibil" },
  ], [locale, onSelectionChange, selectedDocumentIds]);

  return (
    <section className="billing-page__tab">
      <BillingTabToolbar
        actions={(
          <>
            <Button disabled={!selected} onClick={() => selected && onDownloadPdf(selected.id)} variant="outline">Export PDF</Button>
            <Button disabled={!eligible || isMutating} isLoading={isMutating} onClick={() => selected && void onCreateStorno(selected.id)}>Creează storno</Button>
          </>
        )}
        ariaLabel="Toolbar storno"
        context={<p>{selected ? `Plătit înainte de storno: ${formatMoneyMinor(selected.paidMinor, selected.currency, locale)}` : "Selectează o factură emisă."}</p>}
      />
      <DataTable columns={columns} emptyMessage="Nu există facturi eligibile pentru storno." error={error ? getErrorMessage(error) : undefined} getRowKey={(document) => document.id} isLoading={isLoading} rows={eligibleDocuments} />
      {selected ? <section className="billing-page__print-preview" aria-label="Istoric factură originală"><h2>{selected.formattedNumber ?? "Factura"}</h2><p>Factura originală rămâne nemodificată. Plătit înainte de storno: {formatMoneyMinor(selected.paidMinor, selected.currency, locale)}. Plățile istorice rămân asociate facturii originale.</p></section> : null}
    </section>
  );
}

function DocumentsTab({
  canRecordPayment,
  currency,
  documents,
  error,
  isLoading,
  isMutating,
  locale,
  onExport,
  onDownloadPdf,
  onShareDocuments,
  onOpenPreview,
  onRecordPaymentSelected,
  onToggleDocument,
  paymentForm,
  setPaymentForm,
  selectedDocumentIds,
  selectionLabel,
}: {
  readonly canRecordPayment: boolean;
  readonly currency: string;
  readonly documents: readonly BillingDocumentSummary[];
  readonly error: unknown;
  readonly isLoading: boolean;
  readonly isMutating: boolean;
  readonly locale: string;
  readonly onExport: () => void;
  readonly onDownloadPdf: (documentId: string) => void;
  readonly onShareDocuments: (documents: readonly BillingDocumentSummary[], channel: "EMAIL" | "WHATSAPP" | "SHARE") => void;
  readonly onOpenPreview: (documentId: string) => void;
  readonly onRecordPaymentSelected: (documentIds: readonly string[]) => Promise<void>;
  readonly onToggleDocument: (document: BillingDocumentSummary) => void;
  readonly paymentForm: ManualPaymentFormState;
  readonly setPaymentForm: (updater: (current: ManualPaymentFormState) => ManualPaymentFormState) => void;
  readonly selectedDocumentIds: readonly string[];
  readonly selectionLabel: string;
}): ReactNode {
  const [isPaymentOpen, setIsPaymentOpen] = useState(false);
  const selectedDocuments = documents.filter((document) => selectedDocumentIds.includes(document.id));
  const selectedDocument = selectedDocuments[0] ?? null;
  const selectedCount = selectedDocumentIds.length;
  const columns = useMemo<readonly DataTableColumn<BillingDocumentSummary>[]>(() => [
    { id: "select", header: "", align: "center", renderCell: (document) => <BillingRowSelectionCheckbox ariaLabel={`Selectează ${document.formattedNumber ?? "Draft"}`} checked={selectedDocumentIds.includes(document.id)} onChange={() => onToggleDocument(document)} /> },
    { id: "number", header: "Număr", renderCell: (document) => document.formattedNumber ?? "Draft" },
    { id: "type", header: "Tip", renderCell: (document) => toDocumentTypeLabel(document.type) },
    { id: "status", header: "Status", renderCell: (document) => toDocumentStatusLabel(document) },
    { id: "company", header: "Firmă", renderCell: (document) => document.legalEntityCode ?? "-" },
    { id: "clinic", header: "Clinică", renderCell: (document) => document.clinicName },
    { id: "works", header: "Lucrări", renderCell: (document) => document.workCodes.join(", ") || "-" },
    { id: "due", header: "Scadență", renderCell: (document) => document.dueDate ? formatDate(document.dueDate) : "-" },
    { id: "total", header: "Total", align: "right", renderCell: (document) => formatMoneyMinor(document.totalMinor, document.currency, locale) },
    { id: "payment", header: "Încasare", renderCell: (document) => toPaymentStatusLabel(document.paymentStatus) },
    { id: "balance", header: "Sold restant", align: "right", renderCell: (document) => formatMoneyMinor(document.balanceMinor, document.currency, locale) },
  ], [locale, onToggleDocument, selectedDocumentIds]);
  const canUsePaymentForm = selectedDocuments.length > 0 && selectedDocuments.every((document) => document.type === "INVOICE" && (document.status === "ISSUED" || document.status === "PARTIALLY_PAID") && document.balanceMinor > 0);
  const selectedTotalMinor = selectedDocuments.reduce((total, document) => total + document.totalMinor, 0);
  const selectedBalanceMinor = selectedDocuments.reduce((total, document) => total + document.balanceMinor, 0);

  useEffect(() => {
    if (!isPaymentOpen || !canUsePaymentForm) {
      return;
    }

    const nextAmount = formatMoneyInputMinor(selectedBalanceMinor);
    setPaymentForm((current) => {
      if (current.amount === nextAmount) {
        return current;
      }

      return { ...current, amount: nextAmount };
    });
  }, [canUsePaymentForm, isPaymentOpen, selectedBalanceMinor, setPaymentForm]);

  async function recordSelectedPayment(): Promise<void> {
    if (selectedDocuments.length === 0) {
      return;
    }
    await onRecordPaymentSelected(selectedDocuments.map((document) => document.id));
    setIsPaymentOpen(false);
  }

  return (
    <section className="billing-page__tab">
      <BillingTabToolbar
        actions={(
          <>
            <Button onClick={onExport} variant="outline">Export CSV</Button>
            {canRecordPayment ? <Button disabled={!canUsePaymentForm || isMutating} onClick={() => setIsPaymentOpen(true)}>Încasează</Button> : null}
            <Button disabled={selectedCount === 0} onClick={() => onDownloadPdf(selectedDocument ? selectedDocument.id : "")} variant="outline">Export PDF</Button>
            <Button disabled={selectedCount === 0} onClick={() => onShareDocuments(selectedDocuments, "EMAIL")} variant="outline">Trimite email</Button>
            <Button disabled={selectedCount === 0} onClick={() => onShareDocuments(selectedDocuments, "WHATSAPP")} variant="outline">Trimite WhatsApp</Button>
          </>
        )}
        ariaLabel="Toolbar facturi"
        context={<p>{selectedCount} {selectionLabel} selectate · {formatMoneyMinor(selectedTotalMinor, currency, locale)}</p>}
      />
      <DataTable
        columns={columns}
        emptyMessage="Nu există facturi."
        error={error ? getErrorMessage(error) : undefined}
        getRowKey={(document) => document.id}
        isLoading={isLoading}
        onRowAction={(document) => onOpenPreview(document.id)}
        rowActionLabel="Deschide"
        rows={documents}
      />
      {selectedDocument ? (
        <section className="billing-page__print-preview" aria-label="Anexa facturare">
          <h2>{selectedDocument.type === "PROFORMA" ? "PROFORMĂ" : "FACTURĂ"} {selectedDocument.formattedNumber ?? "Draft"}</h2>
          <p>{selectedDocument.legalEntityCode ?? "-"} · {selectedDocument.clinicName} · Total {formatMoneyMinor(selectedDocument.totalMinor, currency, locale)} · Încasat {formatMoneyMinor(selectedDocument.paidMinor, currency, locale)} · Sold restant {formatMoneyMinor(selectedDocument.balanceMinor, currency, locale)}</p>
        </section>
      ) : null}
      {canRecordPayment ? (
        <Modal
          description={selectedDocument ? `${selectedCount} ${selectedCount === 1 ? "factură" : "facturi"} · sold total ${formatMoneyMinor(selectedBalanceMinor, currency, locale)}` : "Selectează una sau mai multe facturi cu sold restant."}
          footer={<Button disabled={!canUsePaymentForm || isMutating} isLoading={isMutating} onClick={() => void recordSelectedPayment()}>Înregistrează încasarea</Button>}
          isOpen={isPaymentOpen}
          onOpenChange={setIsPaymentOpen}
          title="Înregistrare manuală încasare"
        >
          <section className="billing-page__payment-form" aria-label="Înregistrare manuală încasare">
            <div>
              <h3>Evidență încasări</h3>
              <p>Înregistrează manual o plată efectuată în afara aplicației. Aplicația nu procesează bani, nu emite bon fiscal și nu se conectează la POS sau bancă.</p>
            </div>
            <TextInput disabled={!canUsePaymentForm} inputMode="decimal" label="Sumă încasată" placeholder="0.00" value={paymentForm.amount} onChange={(event) => setPaymentForm((current) => ({ ...current, amount: event.target.value }))} />
            <DateInput disabled={!canUsePaymentForm} label="Data încasării" value={paymentForm.paymentDate} onChange={(event) => setPaymentForm((current) => ({ ...current, paymentDate: event.target.value }))} />
            <Select
              disabled={!canUsePaymentForm}
              label="Metoda de încasare"
              options={[
                { label: "Numerar", value: "CASH" },
                { label: "Transfer bancar", value: "BANK_TRANSFER" },
                { label: "Card", value: "CARD" },
                { label: "Altă metodă", value: "OTHER" },
              ]}
              value={paymentForm.method}
              onChange={(event) => setPaymentForm((current) => ({ ...current, method: event.target.value as PaymentMethod }))}
            />
            <TextInput disabled={!canUsePaymentForm} label="Număr chitanță" value={paymentForm.receiptNumber} onChange={(event) => setPaymentForm((current) => ({ ...current, receiptNumber: event.target.value }))} />
            <DateInput disabled={!canUsePaymentForm} label="Data chitanței" value={paymentForm.receiptDate} onChange={(event) => setPaymentForm((current) => ({ ...current, receiptDate: event.target.value }))} />
            <TextInput disabled={!canUsePaymentForm} label="Referință bancară" value={paymentForm.reference} onChange={(event) => setPaymentForm((current) => ({ ...current, reference: event.target.value }))} />
            <TextInput disabled={!canUsePaymentForm} label="Observații" value={paymentForm.notes} onChange={(event) => setPaymentForm((current) => ({ ...current, notes: event.target.value }))} />
          </section>
        </Modal>
      ) : null}
    </section>
  );
}

function toPaymentStatusLabel(status: BillingDocumentSummary["paymentStatus"]): string {
  if (status === "PAID") {
    return "Achitat integral";
  }

  if (status === "PARTIALLY_PAID") {
    return "Plată parțială";
  }

  return "Neachitat";
}

function PaymentsTab({ currency, isLoading, locale, onExport, payments }: { readonly currency: string; readonly isLoading: boolean; readonly locale: string; readonly onExport: () => void; readonly payments: readonly { readonly amountMinor: number; readonly documentNumber: string | null; readonly id: string; readonly method: string; readonly paymentDate: string; readonly receiptNumber: string | null; readonly reference: string | null }[] }): ReactNode {
  const columns = useMemo<readonly DataTableColumn<(typeof payments)[number]>[]>(() => [
    { id: "date", header: "Data", renderCell: (payment) => formatDate(payment.paymentDate) },
    { id: "document", header: "Document", renderCell: (payment) => payment.documentNumber ?? "-" },
    { id: "method", header: "Metodă", renderCell: (payment) => toPaymentMethodLabel(payment.method) },
    { id: "receipt", header: "Chitanță", renderCell: (payment) => payment.receiptNumber ?? payment.reference ?? "-" },
    { id: "amount", header: "Sumă încasată", align: "right", renderCell: (payment) => formatMoneyMinor(payment.amountMinor, currency, locale) },
  ], [currency, locale]);

  return (
    <section className="billing-page__tab">
      <BillingTabToolbar
        actions={<Button onClick={onExport} variant="outline">Export CSV</Button>}
        ariaLabel="Toolbar încasări"
        context={<p>Evidența încasărilor înregistrate în aplicație.</p>}
      />
      <DataTable columns={columns} emptyMessage="Nu există încasări." getRowKey={(payment) => payment.id} isLoading={isLoading} rows={payments} />
    </section>
  );
}

function ReceivablesTab({
  currency,
  error,
  isLoading,
  isMutating,
  items,
  locale,
  onExport,
  onOpenSelected,
  onRecordPaymentSelected,
  onToggleDocument,
  setPaymentForm,
  selectedDocumentIds,
  selectedDocuments,
  paymentForm,
}: {
  readonly currency: string;
  readonly error: unknown;
  readonly isLoading: boolean;
  readonly isMutating: boolean;
  readonly items: readonly BillingReceivableRow[];
  readonly locale: string;
  readonly onExport: () => void;
  readonly onOpenSelected: (documentId: string) => void;
  readonly onRecordPaymentSelected: (documentIds: readonly string[]) => Promise<void>;
  readonly onToggleDocument: (document: BillingReceivableRow) => void;
  readonly setPaymentForm: (updater: (current: ManualPaymentFormState) => ManualPaymentFormState) => void;
  readonly paymentForm: ManualPaymentFormState;
  readonly selectedDocumentIds: readonly string[];
  readonly selectedDocuments: readonly BillingReceivableRow[];
}): ReactNode {
  const [isPaymentOpen, setIsPaymentOpen] = useState(false);
  const selectedCount = selectedDocumentIds.length;
  const selectedDocument = selectedDocuments[0] ?? null;
  const selectedBalanceMinor = selectedDocuments.reduce((total, document) => total + document.balanceMinor, 0);
  const canUsePaymentForm = selectedDocuments.length > 0 && selectedDocuments.every((document) => document.balanceMinor > 0);
  useEffect(() => {
    if (!isPaymentOpen || !selectedDocument) {
      return;
    }

    const nextAmount = formatMoneyInputMinor(selectedBalanceMinor);
    setPaymentForm((current) => {
      if (current.amount === nextAmount) {
        return current;
      }

      return { ...current, amount: nextAmount };
    });
  }, [isPaymentOpen, selectedBalanceMinor, selectedDocument?.documentId, setPaymentForm]);

  async function recordSelectedPayment(): Promise<void> {
    if (!selectedDocument) {
      return;
    }
    await onRecordPaymentSelected(selectedDocuments.map((document) => document.documentId));
    setIsPaymentOpen(false);
  }
  const columns = useMemo<readonly DataTableColumn<BillingReceivableRow>[]>(() => [
    { id: "select", header: "", align: "center", renderCell: (item) => <BillingRowSelectionCheckbox ariaLabel={`Selectează ${item.documentNumber ?? item.documentId}`} checked={selectedDocumentIds.includes(item.documentId)} onChange={() => onToggleDocument(item)} /> },
    { id: "number", header: "Factură", renderCell: (item) => item.documentNumber ?? "-" },
    { id: "clinic", header: "Clinică", renderCell: (item) => item.clinicName },
    { id: "doctor", header: "Medic", renderCell: (item) => item.doctorNames.join(", ") || "-" },
    { id: "patient", header: "Pacient", renderCell: (item) => item.patientNames.join(", ") || "-" },
    { id: "works", header: "Lucrări", renderCell: (item) => item.workCodes.join(", ") || "-" },
    { id: "issue", header: "Emisă", renderCell: (item) => formatDate(item.issueDate) },
    { id: "due", header: "Scadență", renderCell: (item) => item.dueDate ? formatDate(item.dueDate) : "-" },
    { id: "overdue", header: "Restanță", renderCell: (item) => item.daysOverdue > 0 ? `${item.daysOverdue} zile` : "În termen" },
    { id: "balance", header: "Sold", align: "right", renderCell: (item) => formatMoneyMinor(item.balanceMinor, item.currency ?? currency, locale) },
  ], [currency, locale, onToggleDocument, selectedDocumentIds]);

  return (
    <section className="billing-page__tab">
      <BillingTabToolbar
        actions={(
          <>
            <Button onClick={onExport} variant="outline">Export CSV</Button>
            <Button disabled={selectedCount !== 1 || isMutating} onClick={() => selectedDocument ? onOpenSelected(selectedDocument.documentId) : undefined} variant="outline">Deschide documentul</Button>
            <Button disabled={!canUsePaymentForm || isMutating} onClick={() => setIsPaymentOpen(true)}>Înregistrează încasare</Button>
          </>
        )}
        ariaLabel="Toolbar restanțe"
        context={<p>{selectedCount} restanțe selectate</p>}
      />
      <DataTable columns={columns} emptyMessage="Nu există facturi restante sau parțial achitate pentru filtrele curente." error={error ? getErrorMessage(error) : undefined} getRowKey={(item) => item.documentId} isLoading={isLoading} rows={items} />
      {selectedDocument ? (
        <section className="billing-page__print-preview" aria-label="Restanță selectată">
          <h2>{selectedDocument.documentNumber ?? "-"}</h2>
          <p>{selectedDocument.clinicName} · {selectedDocument.doctorNames.join(", ") || "-"} · {formatMoneyMinor(selectedDocument.balanceMinor, selectedDocument.currency ?? currency, locale)} restant</p>
        </section>
      ) : null}
      {selectedDocument ? (
        <Modal
          description={`${selectedCount} ${selectedCount === 1 ? "factură" : "facturi"} · sold total ${formatMoneyMinor(selectedBalanceMinor, selectedDocument.currency ?? currency, locale)}`}
          footer={<Button disabled={!canUsePaymentForm || isMutating} isLoading={isMutating} onClick={() => void recordSelectedPayment()}>Înregistrează încasarea</Button>}
          isOpen={isPaymentOpen}
          onOpenChange={setIsPaymentOpen}
          title="Înregistrare manuală încasare"
        >
          <section className="billing-page__payment-form" aria-label="Înregistrare manuală încasare">
            <div>
              <h3>Evidență încasări</h3>
              <p>Înregistrează manual o plată efectuată în afara aplicației. Aplicația nu procesează bani, nu emite bon fiscal și nu se conectează la POS sau bancă.</p>
            </div>
            <TextInput disabled={!canUsePaymentForm} inputMode="decimal" label="Sumă încasată" placeholder="0.00" value={paymentForm.amount} onChange={(event) => setPaymentForm((current) => ({ ...current, amount: event.target.value }))} />
            <DateInput disabled={!canUsePaymentForm} label="Data încasării" value={paymentForm.paymentDate} onChange={(event) => setPaymentForm((current) => ({ ...current, paymentDate: event.target.value }))} />
            <Select
              disabled={!canUsePaymentForm}
              label="Metoda de încasare"
              options={[
                { label: "Numerar", value: "CASH" },
                { label: "Transfer bancar", value: "BANK_TRANSFER" },
                { label: "Card", value: "CARD" },
                { label: "Altă metodă", value: "OTHER" },
              ]}
              value={paymentForm.method}
              onChange={(event) => setPaymentForm((current) => ({ ...current, method: event.target.value as PaymentMethod }))}
            />
            <TextInput disabled={!canUsePaymentForm} label="Număr chitanță" value={paymentForm.receiptNumber} onChange={(event) => setPaymentForm((current) => ({ ...current, receiptNumber: event.target.value }))} />
            <DateInput disabled={!canUsePaymentForm} label="Data chitanței" value={paymentForm.receiptDate} onChange={(event) => setPaymentForm((current) => ({ ...current, receiptDate: event.target.value }))} />
            <TextInput disabled={!canUsePaymentForm} label="Referință bancară" value={paymentForm.reference} onChange={(event) => setPaymentForm((current) => ({ ...current, reference: event.target.value }))} />
            <TextInput disabled={!canUsePaymentForm} label="Observații" value={paymentForm.notes} onChange={(event) => setPaymentForm((current) => ({ ...current, notes: event.target.value }))} />
          </section>
        </Modal>
      ) : null}
    </section>
  );
}

function MonthCloseTab({
  clinicOverview,
  currency,
  doctorOverview,
  isClosing,
  locale,
  monthLabel,
  onExportRegistry,
  onCloseRegistry,
  onPrintRegistry,
  overview,
  registry,
}: {
  readonly clinicOverview: BillingOverview | undefined;
  readonly currency: string;
  readonly doctorOverview: BillingOverview | undefined;
  readonly isClosing: boolean;
  readonly locale: string;
  readonly monthLabel: string;
  readonly onExportRegistry: () => void;
  readonly onCloseRegistry: () => void;
  readonly onPrintRegistry: () => void;
  readonly overview: BillingOverview | undefined;
  readonly registry: MonthEndRegistry | undefined;
}): ReactNode {
  if (!overview) {
    return <LoadingState text="Se încarcă închiderea lunii" />;
  }

  return (
    <section className="billing-page__tab">
      <div className="billing-page__toolbar billing-page__toolbar--wrap">
        <p className="billing-page__readonly">Perioada selectată: {monthLabel}</p>
        <Button onClick={onExportRegistry} variant="outline">Export registru lunar CSV</Button>
        <Button onClick={onPrintRegistry} variant="outline">Export PDF</Button>
        <Button disabled={isClosing} isLoading={isClosing} onClick={onCloseRegistry} variant="primary">Confirmă închiderea lunii</Button>
      </div>
      {registry ? (
        <div className="billing-page__registry-summary">
          <span>Total emis: {formatMoneyMinor(registry.totalMinor, currency, locale)}</span>
          <span>Încasat: {formatMoneyMinor(registry.paidMinor, currency, locale)}</span>
          <span>Neachitat: {formatMoneyMinor(registry.unpaidTotalMinor, currency, locale)}</span>
          <span>Parțial: {formatMoneyMinor(registry.partialTotalMinor, currency, locale)}</span>
          <span>Achitat: {formatMoneyMinor(registry.paidTotalMinor, currency, locale)}</span>
        </div>
      ) : null}
      <div className="billing-page__month-close">
        <MonthCloseGroupAccordion title="Clinici" overview={clinicOverview ?? overview} currency={currency} locale={locale} />
        <MonthCloseGroupAccordion title="Medici" overview={doctorOverview ?? overview} currency={currency} locale={locale} />
      </div>
    </section>
  );
}

function BillingGuideTab(): ReactNode {
  const items = [
    {
      id: "uninvoiced",
      title: "Lucrări nefacturate",
      content: "Aici selectezi lucrările eligibile și folosești Emite factură pentru fluxul normal sau Revizuiește valorile pentru draftul editabil.",
    },
    {
      id: "statement",
      title: "Notă de plată",
      content: "În fila Note de plată alegi Clinică sau Medic, schimbi sursa între documente și lucrări nefacturate și exporți PDF-ul anexă.",
    },
    {
      id: "invoice",
      title: "Factură",
      content: "Fila Facturi afișează doar documentele emise. Aici deschizi PDF-ul și înregistrezi plăți manuale pe facturile neachitate sau parțial achitate.",
    },
    {
      id: "payment",
      title: "Încasare parțială / totală",
      content: "O plată poate acoperi doar o parte din sold. După fiecare încasare, starea documentului și soldul restant se actualizează.",
    },
    {
      id: "receivables",
      title: "Restanțe",
      content: "Fila Restanțe arată doar documentele cu sold rămas. Din ea poți deschide factura și înregistra încasarea lipsă.",
    },
    {
      id: "month-close",
      title: "Închidere lună",
      content: "Alegi anul și luna, verifici registrul lunar și apoi exporți PDF sau CSV. Arhivarea păstrează o situație separată pentru firma activă.",
    },
    {
      id: "archive",
      title: "Arhivă",
      content: "Arhiva facturare este un spațiu separat pentru lunile istorice. Aici redeschizi situațiile salvate fără să suprascrii închiderea existentă.",
    },
    {
      id: "companies",
      title: "CDT vs NG",
      content: "Firma activă din sidebar separă strict documentele și arhivele. Ce este închis pe CDT nu apare pe NG și invers.",
    },
  ] as const;

  return (
    <section className="billing-page__tab billing-page__guide">
      <Card>
        <CardHeader>
          <CardTitle>Ghid facturare</CardTitle>
          <CardDescription>Fluxul real din aplicație, cu aceleași butoane pe care le folosește managerul.</CardDescription>
        </CardHeader>
        <CardContent>
          <Accordion
            allowMultiple
            items={items.map((item) => ({
              id: item.id,
              title: <strong>{item.title}</strong>,
              content: <p className="billing-page__readonly">{item.content}</p>,
            }))}
          />
        </CardContent>
      </Card>
    </section>
  );
}

function MonthCloseGroupAccordion({
  currency,
  locale,
  overview,
  title,
}: {
  readonly currency: string;
  readonly locale: string;
  readonly overview: BillingOverview;
  readonly title: string;
}): ReactNode {
  return (
    <section className="billing-page__month-close-panel" aria-label={title}>
      <header className="billing-page__month-close-panel-header">
        <h2>{title}</h2>
        <span>{overview.groups.length} grupuri</span>
      </header>
      <Accordion
        allowMultiple
        items={overview.groups.map((group) => ({
          id: group.key,
          title: (
            <span className="billing-page__month-close-trigger">
              <strong>{group.label}</strong>
              <small>{group.count} lucrări · {formatMoneyMinor(group.balanceMinor, currency, locale)} restant</small>
            </span>
          ),
          content: (
            <dl className="billing-page__month-close-details">
              <div><dt>Nefacturat</dt><dd>{formatMoneyMinor(group.uninvoicedMinor, currency, locale)}</dd></div>
              <div><dt>Facturat</dt><dd>{formatMoneyMinor(group.invoicedMinor, currency, locale)}</dd></div>
              <div><dt>Încasat manual</dt><dd>{formatMoneyMinor(group.paidMinor, currency, locale)}</dd></div>
              <div><dt>Sold restant</dt><dd>{formatMoneyMinor(group.balanceMinor, currency, locale)}</dd></div>
            </dl>
          ),
        }))}
      />
    </section>
  );
}

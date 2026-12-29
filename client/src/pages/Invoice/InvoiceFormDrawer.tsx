import { useState, useEffect, useMemo, useRef } from 'react';
import {
  Drawer, Form, Input, Select, Button, Typography, Divider, Tag,
  InputNumber, Table, Space, message, Alert, Grid, DatePicker, Popconfirm, Tooltip,
} from 'antd';
import {
  ExclamationCircleOutlined, SendOutlined, DownloadOutlined, StopOutlined, LinkOutlined, EditOutlined,
} from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { invoicesApi, CreateInvoicePayload } from '@/api/invoices';
import { posApi } from '@/api/pos';
import { sowsApi } from '@/api/sows';
import { Invoice, PO, Customer, CustomerPlant, InvoiceLineItem, SOW } from '@/types';
import { useFormSelectors } from '@/hooks/useFormSelectors';
import { useUnsavedChanges } from '@/hooks/useUnsavedChanges';
import SectionLabel from '@/components/Form/SectionLabel';
import StatusActivityHistory from '@/components/Activity/StatusActivityHistory';
import { COLORS, FONT_SIZE } from '@/constants/theme';
import InvoiceMilestoneAllocationDrawer from './InvoiceMilestoneAllocationDrawer';
import { AllocationFigure, MilestoneDetails, invoiceMilestoneColumns, sowMilestoneDetails } from './milestoneTable';
import MilestoneReceiptsModal, { ReceiptRow } from './MilestoneReceiptsModal';
import InvoiceStatusTag from './InvoiceStatusTag';
import { creditPeriodDaysFor, defaultPayByDate, describeRealizationRule } from '@/utils/creditPeriod';
import { AMOUNT_FORMAT } from '@/utils/format';

const { Text } = Typography;
const { useBreakpoint } = Grid;

interface Props {
  open: boolean;
  invoice: Invoice | null;
  onClose: () => void;
  onSuccess: () => void;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

interface MilestoneAllocation {
  sowId: string;
  sowMilestoneId: string;
  amount: number;         // Invoiced for this milestone on this invoice
  receipts: ReceiptRow[]; // Each amount received, on its own date
  receivedAmount: number; // Total of receipts
  receivedDate?: string;  // YYYY-MM-DD; latest receipt's date
}

/** The received total and latest date that follow from a list of receipts. */
const receiptTotals = (receipts: ReceiptRow[]) => ({
  receivedAmount: round2(receipts.reduce((sum, receipt) => sum + (Number(receipt.amount) || 0), 0)),
  receivedDate: receipts.reduce<string | undefined>(
    (latest, receipt) => (receipt.date && (!latest || receipt.date > latest) ? receipt.date : latest), undefined),
});

/** The billed PO. Its invoice and received totals are the sums of its milestones. */
interface LineRow {
  poId: string;
  description: string;
  milestoneAllocations: MilestoneAllocation[];
}

/** What another issued invoice billed and received for the same PO milestone. */
interface OtherInvoice {
  invoiceNumber: string;
  amount: number;
  receivedAmount: number;
}

/** One table row per SOW milestone covered by the selected PO. */
interface MilestoneRow extends MilestoneDetails {
  key: string;
  poId: string;
  sowId: string;
  sowMilestoneId: string;
  poAmount: number;        // Amount allocated to the milestone on the PO
  availableAmount: number; // The most this invoice can bill for the milestone
  pendingAmount: number;   // Still to be invoiced (an issued invoice's own amount counts as billed)
  otherInvoices: OtherInvoice[];
  expectedAmount: number;  // Amount this invoice bills; can be part of the milestone
  receipts: ReceiptRow[];
  receivedAmount: number;
  receivedDate?: string;
}

const invoiceAmountOf = (line: LineRow): number =>
  round2(line.milestoneAllocations.reduce((sum, item) => sum + item.amount, 0));
const receivedAmountOf = (line: LineRow): number =>
  round2(line.milestoneAllocations.reduce((sum, item) => sum + item.receivedAmount, 0));

/**
 * The milestones on a saved invoice line, with their receipts. Invoices saved before
 * receipts were listed hold one total and date per milestone (read as one receipt),
 * and older drafts one received total per PO line (shared across milestones pro rata).
 */
function toMilestoneAllocations(line: InvoiceLineItem): MilestoneAllocation[] {
  const items = line.milestoneAllocations || [];
  const hasReceipts = items.some((item) => item.receivedAmount !== undefined || item.receipts?.length);
  let unshared = line.receivedAmount || 0;
  return items.map((item, index) => {
    let receipts: ReceiptRow[];
    if (item.receipts?.length) {
      receipts = item.receipts.map((receipt) => ({
        amount: receipt.amount,
        date: receipt.date ? dayjs(receipt.date).format('YYYY-MM-DD') : undefined,
        note: receipt.note,
      }));
    } else {
      let receivedAmount = item.receivedAmount || 0;
      if (!hasReceipts && line.amount > 0) {
        receivedAmount = index === items.length - 1
          ? round2(unshared)
          : round2((line.receivedAmount || 0) * item.amount / line.amount);
        unshared -= receivedAmount;
      }
      receipts = receivedAmount > 0
        ? [{ amount: receivedAmount, date: item.receivedDate ? dayjs(item.receivedDate).format('YYYY-MM-DD') : undefined }]
        : [];
    }
    return {
      sowId: typeof item.sowId === 'string' ? item.sowId : item.sowId._id,
      sowMilestoneId: item.sowMilestoneId,
      amount: item.amount,
      receipts,
      ...receiptTotals(receipts),
    };
  });
}

const EMPTY_RECEIPTS: ReceiptRow[] = [];

const remainingOf = (po: PO): number => {
  const remaining = po.remainingValue ?? ((po.effectivePOValue ?? po.poValue) - (po.invoicedValue || 0));
  return Math.max(remaining, 0);
};

export default function InvoiceFormDrawer({ open, invoice, onClose, onSuccess }: Props) {
  const qc = useQueryClient();
  const screens = useBreakpoint();
  const isMobile = !screens.md;
  const [form] = Form.useForm();
  const isEdit = !!invoice;
  // Once issued, only the received amounts can change.
  const isReceiptMode = !!invoice && invoice.status !== 'draft';

  const {
    customers, plants,
    selectedCustomerId, setSelectedCustomerId,
    selectedPlantId, setSelectedPlantId,
    resetSelectors,
  } = useFormSelectors({ open });

  const [lines, setLines] = useState<LineRow[]>([]);
  // Milestone rows open for editing, with the amounts to restore on Cancel.
  const [editingRows, setEditingRows] = useState<Record<string, { amount: number }>>({});
  // The milestone whose receipts are open in the receipts editor.
  const [receiptsRowKey, setReceiptsRowKey] = useState<string | null>(null);
  const { markDirty, confirmClose } = useUnsavedChanges(open, invoice?._id);

  // POs available to invoice for the selected customer (open/partial with value left).
  const { data: posData, isLoading: isPOsLoading } = useQuery({
    queryKey: ['pos', 'for-invoice', selectedCustomerId],
    queryFn: () => posApi.list({ customerId: selectedCustomerId, limit: 200 }),
    enabled: open && !!selectedCustomerId,
  });
  const customerPOs: PO[] = useMemo(() => (posData?.data as any)?.data || [], [posData]);
  const { data: sowsData } = useQuery({
    queryKey: ['sows', 'for-invoice-milestones', selectedCustomerId],
    queryFn: () => sowsApi.list({ customerId: selectedCustomerId, limit: 200 }),
    enabled: open && !!selectedCustomerId,
  });
  const customerSOWs: SOW[] = useMemo(() => (sowsData?.data as any)?.data || [], [sowsData]);
  // SoWs and POs seen while the drawer is open, so a PO chosen before a customer
  // change is still shown (with a warning) instead of being dropped.
  const seenSOWsRef = useRef(new Map<string, SOW>());
  const sowById = useMemo(() => {
    if (!open) seenSOWsRef.current = new Map();
    customerSOWs.forEach((sow) => seenSOWsRef.current.set(sow._id, sow));
    return new Map(seenSOWsRef.current);
  }, [customerSOWs, open]);
  const { data: invoicesData, isLoading: isInvoicesLoading } = useQuery({
    queryKey: ['invoices', 'milestone-allocations', selectedCustomerId],
    queryFn: () => invoicesApi.list({ customerId: selectedCustomerId, limit: 200 }),
    enabled: open && !!selectedCustomerId,
  });
  const customerInvoices: Invoice[] = useMemo(
    () => (invoicesData?.data as any)?.data || [],
    [invoicesData]
  );
  const otherInvoicesByMilestone = useMemo(() => {
    const byMilestone = new Map<string, OtherInvoice[]>();
    customerInvoices
      .filter((item) => !['draft', 'cancelled'].includes(item.status) && item._id !== invoice?._id)
      .forEach((item) => item.lineItems.forEach((line) => {
        const poId = typeof line.poId === 'string' ? line.poId : line.poId._id;
        toMilestoneAllocations(line).forEach(({ sowId, sowMilestoneId, amount, receivedAmount }) => {
          const key = `${poId}:${sowId}:${sowMilestoneId}`;
          byMilestone.set(key, [
            ...(byMilestone.get(key) || []),
            { invoiceNumber: item.invoiceNumber, amount, receivedAmount },
          ]);
        });
      }));
    return byMilestone;
  }, [customerInvoices, invoice?._id]);
  const availablePOs = useMemo(
    () => customerPOs.filter((p) => p.status !== 'cancelled' && (isEdit || remainingOf(p) > 0)),
    [customerPOs, isEdit]
  );
  const seenPOsRef = useRef(new Map<string, PO>());
  const poById = useMemo(() => {
    if (!open) seenPOsRef.current = new Map();
    customerPOs.forEach((p) => seenPOsRef.current.set(p._id, p));
    return new Map(seenPOsRef.current);
  }, [customerPOs, open]);

  // Currency is taken from the selected POs (the route enforces a single currency).
  const currency = useMemo(() => {
    const first = lines.length > 0 ? poById.get(lines[0].poId) : undefined;
    return first?.currency || customerPOs[0]?.currency || 'USD';
  }, [lines, poById, customerPOs]);

  // ── Pay-By auto-fill ───────────────────────────────────────────────────────────
  // The customer's fixed rule if it has one (e.g. 5th of the 3rd month after the
  // invoice month), else Invoice Date + the site's (or customer's) credit period.
  const selectedPlant = selectedPlantId ? plants.find((p) => p._id === selectedPlantId) : undefined;
  const selectedCustomer = customers.find((c) => c._id === selectedCustomerId);
  const payByRule = useMemo(() => {
    const fixed = selectedCustomer?.realizationRule;
    if (fixed) return `the customer's rule: ${describeRealizationRule(fixed).replace('recognition', 'the invoice month')}`;
    return `site credit period (${creditPeriodDaysFor(selectedCustomer, selectedPlant) ?? 30} days)`;
  }, [selectedCustomer, selectedPlant]);

  const invoiceDate = Form.useWatch('invoiceDate', form);

  // Auto-populate Pay By for new invoices when the invoice date or the rule changes.
  // Edit mode keeps the invoice's saved pay-by date.
  useEffect(() => {
    if (!open || isEdit || !invoiceDate) return;
    form.setFieldsValue({ payByDate: defaultPayByDate(dayjs(invoiceDate), selectedCustomer, selectedPlant) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isEdit, invoiceDate, payByRule]);

  // Default the Site to the customer's default plant once its plants load (create mode).
  useEffect(() => {
    if (!open || isEdit || !selectedCustomerId || selectedPlantId || plants.length === 0) return;
    const def = plants.find((p) => p.isDefault) || plants[0];
    setSelectedPlantId(def._id);
    form.setFieldsValue({ plantId: def._id });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isEdit, selectedCustomerId, plants, selectedPlantId]);

  // ── Populate on open / mode change ──────────────────────────────────────────
  useEffect(() => {
    if (!open) return;
    setEditingRows({});

    if (invoice) {
      const cId = typeof invoice.customerId === 'string' ? invoice.customerId : (invoice.customerId as Customer)._id;
      const pId = invoice.plantId
        ? (typeof invoice.plantId === 'string' ? invoice.plantId : (invoice.plantId as CustomerPlant)._id)
        : '';
      setSelectedCustomerId(cId);
      setSelectedPlantId(pId);
      setLines(
        invoice.lineItems.map((l: InvoiceLineItem) => ({
          poId: typeof l.poId === 'string' ? l.poId : (l.poId as PO)._id,
          description: l.description,
          milestoneAllocations: toMilestoneAllocations(l),
        }))
      );
      form.setFieldsValue({
        customerId: cId,
        plantId: pId || undefined,
        invoiceDate: invoice.invoiceDate ? dayjs(invoice.invoiceDate) : dayjs(),
        payByDate: invoice.payByDate ? dayjs(invoice.payByDate) : dayjs().add(30, 'day'),
        taxAmount: invoice.taxAmount || 0,
        taxDescription: invoice.taxDescription,
        description: invoice.description,
        notes: invoice.notes,
      });
    } else {
      form.resetFields();
      resetSelectors();
      setLines([]);
      form.setFieldsValue({
        invoiceDate: dayjs(),
        payByDate: dayjs().add(30, 'day'),
        taxAmount: 0,
        taxDescription: 'NA',
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, invoice]);

  // ── Line editing ─────────────────────────────────────────────────────────────

  const selectedPOId = lines.length === 1 ? lines[0].poId : undefined;
  const selectedPO = selectedPOId ? poById.get(selectedPOId) : undefined;
  const refId = (value: unknown): string | undefined =>
    !value ? undefined : typeof value === 'string' ? value : (value as { _id: string })._id;
  // The chosen PO is of another customer, or of another site than the one selected.
  const poCustomerMismatch = !!selectedPO && !!selectedCustomerId
    && refId(selectedPO.customerId) !== selectedCustomerId;
  const poSiteMismatch = !!selectedPO && !!selectedPlantId && !!selectedPO.plantId
    && refId(selectedPO.plantId) !== selectedPlantId;

  const onSelectPO = (id?: string) => {
    markDirty();
    setEditingRows({});
    if (!id) {
      setLines([]);
      return;
    }
    setLines((prev) => {
      const existing = prev.find((line) => line.poId === id);
      if (existing) return [existing];
      const po = poById.get(id);
      return [{
        poId: id,
        description: po ? `PO ${po.poNumber}` : '',
        milestoneAllocations: [],
      }];
    });
  };

  const updateLineDescription = (poId: string, description: string) => {
    markDirty();
    setLines((prev) => prev.map((l) => (l.poId === poId ? { ...l, description } : l)));
  };

  /**
   * Default line description: the descriptions of the milestones this line bills,
   * or "PO <number>" before any is billed.
   */
  const autoDescriptionOf = (poId: string, allocations: MilestoneAllocation[]): string => {
    const descriptions = Array.from(new Set(
      allocations
        .filter((item) => item.amount > 0)
        .map((item) => milestoneRows.find((candidate) =>
          candidate.poId === poId
          && candidate.sowId === item.sowId
          && candidate.sowMilestoneId === item.sowMilestoneId)?.description?.trim())
        .filter((description): description is string => !!description)
    ));
    const po = poById.get(poId);
    return descriptions.length ? descriptions.join('; ') : (po ? `PO ${po.poNumber}` : '');
  };

  const updateMilestone = (row: MilestoneRow, values: Partial<Pick<MilestoneAllocation, 'amount' | 'receipts'>>) =>
    setLines((prev) => prev.map((line) => {
      if (line.poId !== row.poId) return line;
      const isRow = (item: MilestoneAllocation) =>
        item.sowId === row.sowId && item.sowMilestoneId === row.sowMilestoneId;
      const current = line.milestoneAllocations.find(isRow)
        || { sowId: row.sowId, sowMilestoneId: row.sowMilestoneId, amount: 0, receipts: [], receivedAmount: 0 };
      const next = { ...current, ...values };
      Object.assign(next, receiptTotals(next.receipts));
      const others = line.milestoneAllocations.filter((item) => !isRow(item));
      const milestoneAllocations = next.amount > 0 || next.receivedAmount > 0 ? [...others, next] : others;
      // Follow the billed milestones until the user writes their own description.
      const isAuto = line.description === autoDescriptionOf(line.poId, line.milestoneAllocations);
      return {
        ...line,
        milestoneAllocations,
        description: isAuto ? autoDescriptionOf(line.poId, milestoneAllocations) : line.description,
      };
    }));

  const startRowEdit = (row: MilestoneRow) =>
    setEditingRows((prev) => ({
      ...prev,
      [row.key]: { amount: row.expectedAmount },
    }));

  const endRowEdit = (row: MilestoneRow, restore: boolean) => {
    if (restore) updateMilestone(row, editingRows[row.key]);
    setEditingRows(({ [row.key]: _closed, ...rest }) => rest);
  };

  const milestoneRows: MilestoneRow[] = lines.flatMap((line) =>
    (poById.get(line.poId)?.allocations || []).flatMap((allocation) => {
      const sowId = typeof allocation.sowId === 'string' ? allocation.sowId : allocation.sowId._id;
      const sow = sowById.get(sowId);
      return (allocation.milestoneAllocations || [])
        .filter((item) => item.amount > 0)
        .map((item) => {
          const key = `${line.poId}:${sowId}:${item.sowMilestoneId}`;
          const otherInvoices = otherInvoicesByMilestone.get(key) || [];
          const alreadyInvoiced = otherInvoices.reduce((sum, other) => sum + other.amount, 0);
          const current = line.milestoneAllocations.find((entry) =>
            entry.sowId === sowId && entry.sowMilestoneId === item.sowMilestoneId
          );
          const availableAmount = round2(Math.max(item.amount - alreadyInvoiced, 0));
          const issuedHere = isReceiptMode ? current?.amount || 0 : 0;
          return {
            key,
            poId: line.poId,
            sowId,
            sowMilestoneId: item.sowMilestoneId,
            stage: alreadyInvoiced + issuedHere > 0 ? 'Invoice' : 'PO',
            ...sowMilestoneDetails(sow, item.sowMilestoneId),
            poNumber: poById.get(line.poId)?.poNumber || '—',
            invoices: [
              ...otherInvoices.map((other) => other.invoiceNumber),
              ...(invoice && current?.amount ? [invoice.invoiceNumber] : []),
            ],
            poAmount: item.amount,
            availableAmount,
            pendingAmount: round2(Math.max(availableAmount - issuedHere, 0)),
            otherInvoices,
            expectedAmount: current?.amount || 0,
            receipts: current?.receipts || EMPTY_RECEIPTS,
            receivedAmount: current?.receivedAmount || 0,
            receivedDate: current?.receivedDate,
          };
        })
        .filter((row) => !isReceiptMode || row.expectedAmount > 0);
    })
  );

  const pendingTotal = round2(milestoneRows.reduce((sum, row) => sum + row.pendingAmount, 0));
  const receivedTotal = round2(lines.reduce((sum, line) => sum + receivedAmountOf(line), 0));
  const subtotal = round2(lines.reduce((sum, line) => sum + invoiceAmountOf(line), 0));
  // Bulk-uploaded invoices carry an amount but no milestone split yet.
  const unassignedAmount = invoice && subtotal === 0
    && invoice.lineItems.every((line) => !line.milestoneAllocations?.length)
    ? invoice.invoiceValue
    : 0;
  const taxAmount = Form.useWatch('taxAmount', form) ?? 0;
  const total = subtotal + Number(taxAmount || 0);

  // ── Mutation ─────────────────────────────────────────────────────────────────

  const invalidateAll = () => {
    ['invoices', 'pos', 'forecast-milestone-breakdown', 'forecasts', 'dashboard-summary']
      .forEach((key) => qc.invalidateQueries({ queryKey: [key] }));
  };
  const errorText = (err: any, fallback: string) =>
    err?.response?.data?.message || err?.response?.data?.errors?.[0]?.msg || fallback;

  // Set by the Issue button: the draft is saved first, then issued.
  const issueAfterSave = useRef(false);
  const [allocationOpen, setAllocationOpen] = useState(false);

  const mutation = useMutation({
    mutationFn: async (payload: CreateInvoicePayload) => {
      const saved = isEdit ? await invoicesApi.update(invoice!._id, payload) : await invoicesApi.create(payload);
      if (!issueAfterSave.current) return { issued: false };
      try {
        await invoicesApi.issue(isEdit ? invoice!._id : saved.data.data!._id);
      } catch (err) {
        // Saved but not issued: close anyway, so a retry edits the draft instead of creating another.
        throw Object.assign(new Error(errorText(err, 'Failed to issue invoice')), { savedDraft: true });
      }
      return { issued: true };
    },
    onSuccess: ({ issued }) => {
      message.success(issued ? 'Invoice issued' : isEdit ? 'Invoice updated' : 'Invoice drafted');
      invalidateAll();
      onSuccess();
    },
    onError: (err: any) => {
      if (err?.savedDraft) {
        message.error(`The draft was saved, but it could not be issued: ${err.message}`, 8);
        invalidateAll();
        onSuccess();
        return;
      }
      message.error(errorText(err, 'Failed to save invoice'));
    },
  });

  const cancelMutation = useMutation({
    mutationFn: () => invoicesApi.cancel(invoice!._id),
    onSuccess: () => { message.success('Invoice cancelled'); invalidateAll(); onSuccess(); },
    onError: (err: any) => message.error(errorText(err, 'Failed to cancel invoice')),
  });

  const downloadPdf = async () => {
    try {
      const resp = await invoicesApi.downloadPdf(invoice!._id);
      const url = window.URL.createObjectURL(new Blob([resp.data as any], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${invoice!.invoiceNumber}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch {
      message.error('Could not download the PDF');
    }
  };

  const isIssued = !!invoice && !['draft', 'cancelled'].includes(invoice.status);
  const headerActions = (
    <Space wrap>
      {!isReceiptMode && (
        <Popconfirm
          title="Issue this invoice?"
          description="Your changes are saved, the PDF is generated and the PO is drawn down. Expected amounts cannot be changed afterwards."
          onConfirm={() => { issueAfterSave.current = true; form.submit(); }}
          okText="Issue"
        >
          <Button type="primary" icon={<SendOutlined />} loading={mutation.isPending && issueAfterSave.current}>
            {isEdit ? 'Issue' : 'Save & Issue'}
          </Button>
        </Popconfirm>
      )}
      {isIssued && (
        <Button icon={<LinkOutlined />} onClick={() => setAllocationOpen(true)}>
          {unassignedAmount > 0 ? 'Allocate SoW Milestones' : 'View SoW Milestones'}
        </Button>
      )}
      {isIssued && <Button icon={<DownloadOutlined />} onClick={() => void downloadPdf()}>Download PDF</Button>}
      {isIssued && invoice!.status !== 'paid' && (
        <Popconfirm
          title="Cancel this invoice?"
          description="The PO drawdown is reversed. This cannot be undone."
          onConfirm={() => cancelMutation.mutate()}
          okText="Cancel invoice"
          okButtonProps={{ danger: true }}
          cancelText="Keep"
        >
          <Button danger icon={<StopOutlined />} loading={cancelMutation.isPending}>Cancel Invoice</Button>
        </Popconfirm>
      )}
    </Space>
  );

  const receiptsPayload = (receipts: ReceiptRow[]) => receipts.map((receipt) => ({
    amount: receipt.amount,
    date: receipt.date!,
    ...(receipt.note?.trim() ? { note: receipt.note.trim() } : {}),
  }));

  const receiptMutation = useMutation({
    mutationFn: () => invoicesApi.updateReceivedAmounts(
      invoice!._id,
      lines.flatMap((line) => line.milestoneAllocations.map((item) => ({
        poId: line.poId,
        sowId: item.sowId,
        sowMilestoneId: item.sowMilestoneId,
        receipts: receiptsPayload(item.receipts),
      })))
    ),
    onSuccess: () => {
      message.success('Received amounts saved');
      qc.invalidateQueries({ queryKey: ['invoices'] });
      qc.invalidateQueries({ queryKey: ['forecast-milestone-breakdown'] });
      qc.invalidateQueries({ queryKey: ['forecasts'] });
      qc.invalidateQueries({ queryKey: ['dashboard-summary'] });
      onSuccess();
    },
    onError: (err: any) => {
      const data = err?.response?.data;
      message.error(data?.message || data?.errors?.[0]?.msg || 'Failed to save received amounts');
    },
  });

  const handleFinish = (values: any) => {
    // Name milestones by their payment milestone, as shown in the table.
    const milestoneName = (sowId: string, sowMilestoneId: string) => {
      const row = milestoneRows.find((r) => r.sowId === sowId && r.sowMilestoneId === sowMilestoneId);
      return row ? `${row.paymentMilestone}${row.description ? ` (${row.description})` : ''}` : 'a milestone';
    };
    const allItems = lines.flatMap((line) => line.milestoneAllocations);
    const overReceived = allItems.filter((item) => item.receivedAmount > item.amount + 0.01);
    if (overReceived.length > 0) {
      message.error(`Received amounts cannot add up to more than the expected amount for a milestone. Check: ${overReceived.map((item) => milestoneName(item.sowId, item.sowMilestoneId)).join('; ')}`, 8);
      return;
    }
    const undatedReceipts = allItems.filter((item) => item.receipts.some((receipt) => !receipt.date));
    if (undatedReceipts.length > 0) {
      message.error(`Every receipt needs a received date. Press Receipts on the milestone to add it. Check: ${undatedReceipts.map((item) => milestoneName(item.sowId, item.sowMilestoneId)).join('; ')}`, 8);
      return;
    }
    if (isReceiptMode) {
      receiptMutation.mutate();
      return;
    }
    const overInvoiced = milestoneRows.filter((row) => row.expectedAmount > row.availableAmount + 0.01);
    if (overInvoiced.length > 0) {
      const names = overInvoiced.map((row) => `${row.paymentMilestone}${row.description ? ` (${row.description})` : ''}`);
      message.error(`Expected amount cannot be greater than the amount still to be invoiced for a milestone. Check: ${names.join('; ')}`, 8);
      return;
    }
    const validLines = lines.filter((line) => invoiceAmountOf(line) > 0);
    if (validLines.length === 0) {
      message.error('Enter an expected amount for at least one milestone');
      return;
    }
    if (validLines.length > 1) {
      message.error('An invoice can only be raised against one PO.');
      return;
    }

    const payload: CreateInvoicePayload = {
      customerId: values.customerId,
      plantId: values.plantId || selectedPlantId || undefined,
      invoiceDate: values.invoiceDate.format('YYYY-MM-DD'),
      payByDate: values.payByDate.format('YYYY-MM-DD'),
      lineItems: validLines.map((l) => ({
        poId: l.poId,
        description: l.description,
        amount: invoiceAmountOf(l),
        receivedAmount: receivedAmountOf(l),
        milestoneAllocations: l.milestoneAllocations
          .filter((item) => item.amount > 0)
          .map(({ sowId, sowMilestoneId, amount, receipts }) => ({
            sowId, sowMilestoneId, amount, receipts: receiptsPayload(receipts),
          })),
      })),
      taxAmount: Number(values.taxAmount) || 0,
      taxDescription: values.taxDescription || 'NA',
      description: values.description,
      notes: values.notes,
    };
    mutation.mutate(payload);
  };

  // ── Line-item table ────────────────────────────────────────────────────────────

  // Keep the figures to fill in on screen; on a phone they would cover the whole table.
  const pinned = isMobile ? undefined : 'right' as const;
  // All milestones of an invoice are on the one PO picked above, so no PO column.
  const detailColumns = invoiceMilestoneColumns.filter((column) => column.key !== 'poNumber');
  const columns = [
    ...detailColumns,
    {
      title: `Milestone Allocation (${currency})`,
      dataIndex: 'pendingAmount',
      key: 'pendingAmount',
      width: 190,
      fixed: pinned,
      render: (available: number, row: MilestoneRow) => {
        const when = isReceiptMode ? 'on other invoices' : 'earlier';
        const invoiced = round2(row.otherInvoices.reduce((sum, other) => sum + other.amount, 0));
        const received = round2(row.otherInvoices.reduce((sum, other) => sum + other.receivedAmount, 0));
        return (
          <div>
            <AllocationFigure label="PO amount" value={row.poAmount} />
            <AllocationFigure label={`Invoiced ${when}`} value={invoiced} />
            <AllocationFigure label="Available to invoice" value={available} color={COLORS.primary} />
            <AllocationFigure label={`Received ${when}`} value={received} color={COLORS.success} />
            {row.otherInvoices.map((other) => (
              <Text key={other.invoiceNumber} type="secondary" style={{ display: 'block', fontSize: FONT_SIZE.xs }}>
                {other.invoiceNumber}: invoiced {other.amount.toLocaleString(undefined, AMOUNT_FORMAT)}, received {other.receivedAmount.toLocaleString(undefined, AMOUNT_FORMAT)}
              </Text>
            ))}
          </div>
        );
      },
    },
    {
      title: `Expected Amount (${currency})`,
      dataIndex: 'expectedAmount',
      key: 'expectedAmount',
      width: 120,
      fixed: pinned,
      align: 'right' as const,
      render: (value: number, row: MilestoneRow) => isReceiptMode || !editingRows[row.key] ? (
        <Text type={!isReceiptMode && value > row.availableAmount + 0.01 ? 'danger' : undefined}>{value.toLocaleString(undefined, AMOUNT_FORMAT)}</Text>
      ) : (
        <InputNumber
          value={value}
          min={0}
          max={row.availableAmount}
          precision={2}
          size="small"
          status={value > row.availableAmount + 0.01 ? 'error' : undefined}
          style={{ width: '100%' }}
          onChange={(next) => { markDirty(); updateMilestone(row, { amount: next ?? 0 }); }}
        />
      ),
    },
    {
      title: `Received Amount (${currency})`,
      dataIndex: 'receivedAmount',
      key: 'receivedAmount',
      width: 120,
      fixed: pinned,
      align: 'right' as const,
      render: (value: number, row: MilestoneRow) => (
        <Text type={value > row.expectedAmount + 0.01 ? 'danger' : undefined}>{value.toLocaleString(undefined, AMOUNT_FORMAT)}</Text>
      ),
    },
    {
      title: 'Receipts',
      dataIndex: 'receipts',
      key: 'receipts',
      width: 170,
      fixed: pinned,
      render: (receipts: ReceiptRow[], row: MilestoneRow) => (
        <div>
          {receipts.map((receipt, index) => (
            <Text
              key={index}
              type={receipt.date ? 'secondary' : 'danger'}
              style={{ display: 'block', fontSize: FONT_SIZE.xs }}
              title={receipt.note || undefined}
            >
              {receipt.date ? dayjs(receipt.date).format('DD MMM YYYY') : 'Date required'}: {Number(receipt.amount).toLocaleString(undefined, AMOUNT_FORMAT)}
            </Text>
          ))}
          {/* disabled={false}: the form is disabled on issued invoices, but receipts stay editable. */}
          <Button
            size="small"
            type="link"
            disabled={false}
            style={{ padding: 0 }}
            onClick={() => setReceiptsRowKey(row.key)}
          >
            {receipts.length ? 'Edit receipts' : 'Add receipt'}
          </Button>
        </div>
      ),
    },
    // Expected amounts can only change on a draft.
    ...(isReceiptMode ? [] : [{
      title: '',
      key: 'actions',
      width: 80,
      fixed: pinned,
      align: 'center' as const,
      render: (_: unknown, row: MilestoneRow) => editingRows[row.key] ? (
        <Space direction="vertical" size={4}>
          <Button size="small" type="primary" onClick={() => endRowEdit(row, false)}>Done</Button>
          <Button size="small" onClick={() => endRowEdit(row, true)}>Cancel</Button>
        </Space>
      ) : (
        <Tooltip title="Edit expected amount">
          <Button size="small" icon={<EditOutlined />} aria-label="Edit expected amount" onClick={() => startRowEdit(row)} />
        </Tooltip>
      ),
    }]),
  ];

  const receiptsRow = receiptsRowKey ? milestoneRows.find((row) => row.key === receiptsRowKey) : undefined;

  return (
    <Drawer
      title={invoice ? (
        <Space>
          {`Invoice: ${invoice.invoiceNumber}`}
          <InvoiceStatusTag invoice={invoice} />
        </Space>
      ) : 'New Invoice'}
      extra={headerActions}
      open={open}
      onClose={() => confirmClose(onClose, Object.keys(editingRows).length > 0)}
      maskClosable={false}
      width={isMobile ? '100%' : '92vw'}
      destroyOnHidden
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>
            Total: <strong>{currency} {total.toLocaleString(undefined, AMOUNT_FORMAT)}</strong>
          </Text>
          <Space>
            <Button onClick={() => confirmClose(onClose, Object.keys(editingRows).length > 0)}>Cancel</Button>
            <Button
              type="primary"
              loading={(mutation.isPending && !issueAfterSave.current) || receiptMutation.isPending}
              disabled={isReceiptMode && unassignedAmount > 0}
              onClick={() => { issueAfterSave.current = false; form.submit(); }}
            >
              {isReceiptMode ? 'Save Receipts' : isEdit ? 'Save Changes' : 'Save Draft'}
            </Button>
          </Space>
        </div>
      }
    >
      {isReceiptMode && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="This invoice is issued, so only its receipts can be changed."
          description="Press Add receipt or Edit receipts on a milestone and add one line per payment, with the date it came in. The status changes to Partially Paid or Paid when you save. Enter amounts excluding tax."
        />
      )}
      <Form form={form} layout="vertical" onFinish={handleFinish} onValuesChange={markDirty} requiredMark="optional" disabled={isReceiptMode}>
        <SectionLabel>Customer & Site</SectionLabel>
        {/* Side by side on wide screens to keep this section short. */}
        <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', columnGap: 12 }}>
          <Form.Item name="customerId" label="Customer" rules={[{ required: true, message: 'Select a customer' }]}>
            <Select
              showSearch
              placeholder="Select customer"
              disabled={isEdit}
              options={customers.map((c) => ({ value: c._id, label: c.displayName || c.name }))}
              filterOption={(input, option) =>
                String(option?.label).toLowerCase().includes(input.toLowerCase())
              }
              onChange={(id) => {
                setSelectedCustomerId(id);
                setSelectedPlantId('');
                form.setFieldsValue({ plantId: undefined });
                // The chosen PO and its milestones are kept; the user is asked to check them.
                if (lines.length > 0) {
                  message.warning('Customer changed. The selected PO and its milestones are kept. Check that they belong to this customer.', 6);
                }
              }}
            />
          </Form.Item>

          <Form.Item
            name="plantId"
            label="Site"
            rules={plants.length > 0 ? [{ required: true, message: 'Select a site' }] : []}
          >
            <Select
              showSearch
              placeholder={selectedCustomerId ? 'Select site' : 'Select a customer first'}
              disabled={!selectedCustomerId || isReceiptMode}
              options={plants.map((p) => ({
                value: p._id,
                label: p.isDefault ? `${p.plantName} (default)` : p.plantName,
              }))}
              filterOption={(input, option) =>
                String(option?.label).toLowerCase().includes(input.toLowerCase())
              }
              onChange={(id) => {
                setSelectedPlantId(id);
                const po = selectedPOId ? poById.get(selectedPOId) : undefined;
                if (po?.plantId && refId(po.plantId) !== id) {
                  message.warning('Site changed. The selected PO is for another site. It is kept: check the PO and its milestones.', 6);
                }
              }}
            />
          </Form.Item>
        </div>

        {/* ── Invoice details ─────────────────────────────────────────── */}
        <SectionLabel>Invoice Details</SectionLabel>
        <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 12 }}>
          <Form.Item name="invoiceDate" label="Invoice Date" rules={[{ required: true, message: 'Required' }]}>
            <DatePicker style={{ width: '100%' }} format="DD MMM YYYY" />
          </Form.Item>
          <Form.Item
            name="payByDate"
            label="Pay By"
            rules={[{ required: true, message: 'Required' }]}
            extra={
              !isEdit && (
                <Text type="secondary" style={{ fontSize: FONT_SIZE.xs }}>
                  Auto-set from {payByRule}
                </Text>
              )
            }
          >
            <DatePicker style={{ width: '100%' }} format="DD MMM YYYY" />
          </Form.Item>
        </div>

        {/* ── Purchase Orders ─────────────────────────────────────────── */}
        <SectionLabel>
          Purchase Order
          <Tag style={{ marginLeft: 8, fontWeight: 400, textTransform: 'none', letterSpacing: 0 }}>
            {lines.length}
          </Tag>
        </SectionLabel>
        <Text type="secondary" style={{ fontSize: FONT_SIZE.sm, display: 'block', marginBottom: 12 }}>
          Select one PO for this invoice. You can raise multiple invoices against the same PO. Press Edit on a milestone to enter its expected amount — it can be part of the milestone, and the rest can go on a later invoice.
        </Text>

        <Select
          showSearch
          allowClear
          placeholder={selectedCustomerId ? 'Select a PO to invoice' : 'Select a customer first'}
          disabled={!selectedCustomerId || isReceiptMode}
          style={{ width: '100%', marginBottom: 12 }}
          value={selectedPOId}
          onChange={onSelectPO}
          options={[
            ...availablePOs,
            // A PO chosen before a customer change stays listed so it shows by number.
            ...(selectedPO && !availablePOs.some((p) => p._id === selectedPO._id) ? [selectedPO] : []),
          ].map((p) => ({
            value: p._id,
            searchLabel: `${p.poNumber}`.toLowerCase(),
            label: (
              <span>
                <Text code style={{ fontSize: FONT_SIZE.sm }}>{p.poNumber}</Text>
                <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, marginLeft: 6 }}>
                  remaining {p.currency} {remainingOf(p).toLocaleString(undefined, AMOUNT_FORMAT)}
                </Text>
              </span>
            ),
          }))}
          filterOption={(input, option: any) =>
            (option?.searchLabel ?? '').includes(input.toLowerCase())
          }
        />

        {(poCustomerMismatch || poSiteMismatch) && selectedPO && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            message="Check the selected PO"
            description={poCustomerMismatch
              ? `PO ${selectedPO.poNumber} belongs to another customer. Check the PO, its SoWs and milestones. An invoice can only be saved against a PO of the selected customer, so choose another PO or change the customer back.`
              : `PO ${selectedPO.poNumber} was received for another site. Check the PO, its SoWs and milestones before saving.`}
          />
        )}

        {lines.length > 0 && (
          <>
          <Form.Item label="Line description (printed on the invoice)">
            <Input.TextArea
              value={lines[0].description}
              placeholder="What is being billed"
              autoSize={{ minRows: 3, maxRows: 8 }}
              onChange={(e) => updateLineDescription(lines[0].poId, e.target.value)}
            />
          </Form.Item>
          <SectionLabel>Invoice Amounts</SectionLabel>
          {unassignedAmount > 0 && (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
              message={isReceiptMode
                ? 'This invoice has no milestone split. Use "Allocate SoW Milestones" at the top of this drawer first, then record the received amount.'
                : `This draft was created for ${currency} ${unassignedAmount.toLocaleString(undefined, AMOUNT_FORMAT)} without a milestone split. Enter the expected amount against its milestones.`}
            />
          )}
          <Table<MilestoneRow>
            dataSource={milestoneRows}
            columns={columns}
            loading={isPOsLoading || isInvoicesLoading}
            pagination={false}
            size="small"
            scroll={{ x: columns.reduce((sum, column) => sum + (Number(column.width) || 0), 0) }}
            style={{ marginBottom: 12 }}
            locale={{ emptyText: 'Assign this PO to SoW milestones before invoicing it.' }}
            summary={() => (
              <Table.Summary.Row>
                <Table.Summary.Cell index={0} colSpan={detailColumns.length}>
                  <Text strong style={{ fontSize: FONT_SIZE.sm }}>Total ({currency})</Text>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={detailColumns.length} align="right">
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <Text type="secondary" style={{ fontSize: FONT_SIZE.xs }}>Available to invoice</Text>
                    <Text strong>{pendingTotal.toLocaleString(undefined, AMOUNT_FORMAT)}</Text>
                  </div>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={detailColumns.length + 1} align="right">
                  <Text strong style={{ color: COLORS.primary }}>{subtotal.toLocaleString(undefined, AMOUNT_FORMAT)}</Text>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={detailColumns.length + 2} align="right">
                  <Text strong style={{ color: COLORS.success }}>{receivedTotal.toLocaleString(undefined, AMOUNT_FORMAT)}</Text>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={detailColumns.length + 3} />
                {!isReceiptMode && <Table.Summary.Cell index={detailColumns.length + 4} />}
              </Table.Summary.Row>
            )}
          />
          </>
        )}

        {/* ── Tax ──────────────────────────────────────────────────────── */}
        <SectionLabel>Tax</SectionLabel>
        <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 12 }}>
          <Form.Item name="taxDescription" label="Tax Description">
            <Input placeholder="e.g. GST 18% / NA" maxLength={60} />
          </Form.Item>
          <Form.Item name="taxAmount" label="Tax Amount">
            <InputNumber min={0} precision={2} style={{ width: '100%' }} addonBefore={currency} />
          </Form.Item>
        </div>

        <Alert
          type="info"
          showIcon={false}
          style={{ marginBottom: 16, padding: '8px 12px' }}
          message={
            <Text style={{ fontSize: FONT_SIZE.sm }}>
              Invoice total: <strong>{currency} {total.toLocaleString(undefined, AMOUNT_FORMAT)}</strong>
            </Text>
          }
        />

        {!isReceiptMode && lines.some((l) => {
          const po = poById.get(l.poId);
          return po && invoiceAmountOf(l) > remainingOf(po);
        }) && (
          <Alert
            type="warning"
            showIcon
            icon={<ExclamationCircleOutlined />}
            style={{ marginBottom: 16 }}
            message="One or more lines exceed the PO's remaining value"
            description={<Text style={{ fontSize: FONT_SIZE.sm }}>You can still save, but the PO will be over-invoiced.</Text>}
          />
        )}

        <Divider style={{ margin: '4px 0 12px' }} />
        <Form.Item name="notes" label="Notes">
          <Input.TextArea rows={2} placeholder="Internal notes (not printed on the PDF)…" maxLength={500} showCount />
        </Form.Item>
      </Form>
      {invoice && <StatusActivityHistory entityType="invoice" entityId={invoice._id} />}
      <MilestoneReceiptsModal
        open={!!receiptsRow}
        title={[receiptsRow?.paymentMilestone, receiptsRow?.description].filter((part) => part && part !== '—').join(' · ') || 'Milestone'}
        currency={currency}
        invoicedAmount={receiptsRow?.expectedAmount || 0}
        recognitionDate={receiptsRow?.recognitionDate}
        receipts={receiptsRow?.receipts || EMPTY_RECEIPTS}
        onCancel={() => setReceiptsRowKey(null)}
        onOk={(receipts) => {
          if (receiptsRow) { markDirty(); updateMilestone(receiptsRow, { receipts }); }
          setReceiptsRowKey(null);
        }}
      />
      <InvoiceMilestoneAllocationDrawer
        open={allocationOpen}
        invoice={allocationOpen ? invoice : null}
        onClose={() => setAllocationOpen(false)}
        onSaved={onSuccess}
      />
    </Drawer>
  );
}

import { useState, useEffect, useMemo, useRef } from 'react';
import {
  Drawer, Form, Input, Select, Button, Typography, Divider, Tag,
  InputNumber, Table, Space, message, Alert, Grid, DatePicker, Popconfirm,
} from 'antd';
import {
  ExclamationCircleOutlined, SendOutlined, DownloadOutlined, StopOutlined, LinkOutlined,
} from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { invoicesApi, CreateInvoicePayload } from '@/api/invoices';
import { posApi } from '@/api/pos';
import { sowsApi } from '@/api/sows';
import { Invoice, PO, Customer, CustomerPlant, InvoiceLineItem, SOW } from '@/types';
import { useFormSelectors } from '@/hooks/useFormSelectors';
import SectionLabel from '@/components/Form/SectionLabel';
import StatusActivityHistory from '@/components/Activity/StatusActivityHistory';
import { COLORS, FONT_SIZE, INVOICE_STATUS_COLORS, INVOICE_STATUS_LABELS } from '@/constants/theme';
import InvoiceMilestoneAllocationDrawer from './InvoiceMilestoneAllocationDrawer';
import { AllocationFigure, MilestoneDetails, milestoneDetailColumns, sowMilestoneDetails } from './milestoneTable';

const { Text } = Typography;
const { useBreakpoint } = Grid;

interface Props {
  open: boolean;
  invoice: Invoice | null;
  onClose: () => void;
  onSuccess: () => void;
}

interface MilestoneAllocation {
  sowId: string;
  sowMilestoneId: string;
  amount: number;         // Invoiced for this milestone on this invoice
  receivedAmount: number; // Received for this milestone against this invoice
  receivedDate?: string;  // YYYY-MM-DD; when the received amount arrived
}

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
  receivedAmount: number;
  receivedDate?: string;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;
const invoiceAmountOf = (line: LineRow): number =>
  round2(line.milestoneAllocations.reduce((sum, item) => sum + item.amount, 0));
const receivedAmountOf = (line: LineRow): number =>
  round2(line.milestoneAllocations.reduce((sum, item) => sum + item.receivedAmount, 0));

/** Older drafts hold one received total per PO line; share it across milestones pro rata. */
function toMilestoneAllocations(line: InvoiceLineItem): MilestoneAllocation[] {
  const items = line.milestoneAllocations || [];
  const hasReceipts = items.some((item) => item.receivedAmount !== undefined);
  let unshared = line.receivedAmount || 0;
  return items.map((item, index) => {
    let receivedAmount = item.receivedAmount || 0;
    if (!hasReceipts && line.amount > 0) {
      receivedAmount = index === items.length - 1
        ? round2(unshared)
        : round2((line.receivedAmount || 0) * item.amount / line.amount);
      unshared -= receivedAmount;
    }
    return {
      sowId: typeof item.sowId === 'string' ? item.sowId : item.sowId._id,
      sowMilestoneId: item.sowMilestoneId,
      amount: item.amount,
      receivedAmount,
      receivedDate: item.receivedDate ? dayjs(item.receivedDate).format('YYYY-MM-DD') : undefined,
    };
  });
}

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
  const [editingRows, setEditingRows] = useState<Record<string, { amount: number; receivedAmount: number; receivedDate?: string }>>({});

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
  const sowById = useMemo(() => new Map(customerSOWs.map((sow) => [sow._id, sow])), [customerSOWs]);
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
  const poById = useMemo(() => {
    const m = new Map<string, PO>();
    customerPOs.forEach((p) => m.set(p._id, p));
    return m;
  }, [customerPOs]);

  // Currency is taken from the selected POs (the route enforces a single currency).
  const currency = useMemo(() => {
    const first = lines.length > 0 ? poById.get(lines[0].poId) : undefined;
    return first?.currency || customerPOs[0]?.currency || 'USD';
  }, [lines, poById, customerPOs]);

  // ── Pay-By auto-fill from the selected site's credit period ──────────────────
  // The chosen Site (CustomerPlant) drives the credit period: its creditPeriodDays
  // overrides the customer default; Pay By = Invoice Date + credit period.
  const creditPeriodDays = useMemo(() => {
    const plant = selectedPlantId ? plants.find((p) => p._id === selectedPlantId) : undefined;
    const customer = customers.find((c) => c._id === selectedCustomerId);
    return plant?.creditPeriodDays ?? customer?.defaultCreditPeriodDays ?? 30;
  }, [selectedPlantId, plants, customers, selectedCustomerId]);

  const invoiceDate = Form.useWatch('invoiceDate', form);

  // Auto-populate Pay By for new invoices when the invoice date or credit period changes.
  // Edit mode keeps the invoice's saved pay-by date.
  useEffect(() => {
    if (!open || isEdit || !invoiceDate) return;
    form.setFieldsValue({ payByDate: dayjs(invoiceDate).add(creditPeriodDays, 'day') });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isEdit, invoiceDate, creditPeriodDays]);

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

  const onSelectPO = (id?: string) => {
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

  const updateLineDescription = (poId: string, description: string) =>
    setLines((prev) => prev.map((l) => (l.poId === poId ? { ...l, description } : l)));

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

  const updateMilestone = (row: MilestoneRow, values: Partial<Pick<MilestoneAllocation, 'amount' | 'receivedAmount' | 'receivedDate'>>) =>
    setLines((prev) => prev.map((line) => {
      if (line.poId !== row.poId) return line;
      const isRow = (item: MilestoneAllocation) =>
        item.sowId === row.sowId && item.sowMilestoneId === row.sowMilestoneId;
      const current = line.milestoneAllocations.find(isRow)
        || { sowId: row.sowId, sowMilestoneId: row.sowMilestoneId, amount: 0, receivedAmount: 0 };
      const next = { ...current, ...values };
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
      [row.key]: { amount: row.expectedAmount, receivedAmount: row.receivedAmount, receivedDate: row.receivedDate },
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

  const receiptMutation = useMutation({
    mutationFn: () => invoicesApi.updateReceivedAmounts(
      invoice!._id,
      lines.flatMap((line) => line.milestoneAllocations.map((item) => ({
        poId: line.poId,
        sowId: item.sowId,
        sowMilestoneId: item.sowMilestoneId,
        receivedAmount: item.receivedAmount,
        receivedDate: item.receivedAmount > 0 ? item.receivedDate || null : null,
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
    if (lines.some((line) => line.milestoneAllocations.some((item) => item.receivedAmount > item.amount))) {
      message.error('Received amount cannot be greater than the expected amount for a milestone.');
      return;
    }
    if (lines.some((line) => line.milestoneAllocations.some((item) => item.receivedAmount > 0 && !item.receivedDate))) {
      message.error('Enter the received date for every milestone with a received amount.');
      return;
    }
    if (isReceiptMode) {
      receiptMutation.mutate();
      return;
    }
    if (milestoneRows.some((row) => row.expectedAmount > row.availableAmount + 0.01)) {
      message.error('Expected amount cannot be greater than the amount still to be invoiced for a milestone.');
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
        milestoneAllocations: l.milestoneAllocations.filter((item) => item.amount > 0),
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
  const columns = [
    ...milestoneDetailColumns,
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
                {other.invoiceNumber}: invoiced {other.amount.toLocaleString()}, received {other.receivedAmount.toLocaleString()}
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
        <Text type={!isReceiptMode && value > row.availableAmount + 0.01 ? 'danger' : undefined}>{value.toLocaleString()}</Text>
      ) : (
        <InputNumber
          value={value}
          min={0}
          max={row.availableAmount}
          precision={2}
          size="small"
          status={value > row.availableAmount + 0.01 ? 'error' : undefined}
          style={{ width: '100%' }}
          onChange={(next) => updateMilestone(row, { amount: next ?? 0 })}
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
      render: (value: number, row: MilestoneRow) => !editingRows[row.key] ? (
        <Text type={value > row.expectedAmount ? 'danger' : undefined}>{value.toLocaleString()}</Text>
      ) : (
        <InputNumber
          value={value}
          min={0}
          max={row.expectedAmount}
          disabled={false}
          precision={2}
          size="small"
          status={value > row.expectedAmount ? 'error' : undefined}
          style={{ width: '100%' }}
          onChange={(next) => updateMilestone(row, {
            receivedAmount: next ?? 0,
            // Suggest today for a new receipt; the user can change it.
            ...((next ?? 0) > 0 && !row.receivedDate ? { receivedDate: dayjs().format('YYYY-MM-DD') } : {}),
          })}
        />
      ),
    },
    {
      title: 'Received Date',
      dataIndex: 'receivedDate',
      key: 'receivedDate',
      width: 130,
      fixed: pinned,
      render: (value: string | undefined, row: MilestoneRow) => !editingRows[row.key] ? (
        row.receivedAmount > 0
          ? <Text type={value ? undefined : 'danger'}>{value ? dayjs(value).format('DD MMM YYYY') : 'Required'}</Text>
          : <Text type="secondary">—</Text>
      ) : (
        <DatePicker
          value={value ? dayjs(value) : null}
          format="DD MMM YYYY"
          size="small"
          disabled={row.receivedAmount <= 0}
          disabledDate={(d) => d.isAfter(dayjs(), 'day')}
          status={row.receivedAmount > 0 && !value ? 'error' : undefined}
          style={{ width: '100%' }}
          onChange={(next) => updateMilestone(row, { receivedDate: next ? next.format('YYYY-MM-DD') : undefined })}
        />
      ),
    },
    {
      title: '',
      key: 'actions',
      width: 80,
      fixed: pinned,
      align: 'center' as const,
      // disabled={false}: the form is disabled on issued invoices, but receipts stay editable.
      render: (_: unknown, row: MilestoneRow) => editingRows[row.key] ? (
        <Space direction="vertical" size={4}>
          <Button size="small" type="primary" disabled={false} onClick={() => endRowEdit(row, false)}>Done</Button>
          <Button size="small" disabled={false} onClick={() => endRowEdit(row, true)}>Cancel</Button>
        </Space>
      ) : (
        <Button size="small" disabled={false} onClick={() => startRowEdit(row)}>Edit</Button>
      ),
    },
  ];

  return (
    <Drawer
      title={invoice ? (
        <Space>
          {`Invoice: ${invoice.invoiceNumber}`}
          <Tag color={INVOICE_STATUS_COLORS[invoice.status]}>{INVOICE_STATUS_LABELS[invoice.status]}</Tag>
        </Space>
      ) : 'New Invoice'}
      extra={headerActions}
      open={open}
      onClose={onClose}
      maskClosable={false}
      width={isMobile ? '100%' : '92vw'}
      destroyOnHidden
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>
            Total: <strong>{currency} {total.toLocaleString()}</strong>
          </Text>
          <Space>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              type="primary"
              loading={(mutation.isPending && !issueAfterSave.current) || receiptMutation.isPending}
              disabled={isReceiptMode && unassignedAmount > 0}
              onClick={() => { issueAfterSave.current = false; form.submit(); }}
            >
              {isReceiptMode ? 'Save Received Amount' : isEdit ? 'Save Changes' : 'Save Draft'}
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
          message="This invoice is issued, so only Received Amount can be changed."
          description="The status changes to Partially Paid or Paid when you save. Enter amounts excluding tax."
        />
      )}
      <Form form={form} layout="vertical" onFinish={handleFinish} requiredMark="optional" disabled={isReceiptMode}>
        {/* ── Customer ─────────────────────────────────────────────────── */}
        <SectionLabel>Customer</SectionLabel>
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
              setLines([]);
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
            onChange={(id) => setSelectedPlantId(id)}
          />
        </Form.Item>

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
                  Auto-set from site credit period ({creditPeriodDays} days)
                </Text>
              )
            }
          >
            <DatePicker style={{ width: '100%' }} format="DD MMM YYYY" />
          </Form.Item>
        </div>

        <Form.Item name="description" label="Summary (optional)">
          <Input placeholder="e.g. Q1 milestone billing" maxLength={200} />
        </Form.Item>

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
          options={availablePOs.map((p) => ({
            value: p._id,
            searchLabel: `${p.poNumber}`.toLowerCase(),
            label: (
              <span>
                <Text code style={{ fontSize: FONT_SIZE.sm }}>{p.poNumber}</Text>
                <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, marginLeft: 6 }}>
                  remaining {p.currency} {remainingOf(p).toLocaleString()}
                </Text>
              </span>
            ),
          }))}
          filterOption={(input, option: any) =>
            (option?.searchLabel ?? '').includes(input.toLowerCase())
          }
        />

        {lines.length > 0 && (
          <>
          <Form.Item label="Line description (printed on the invoice PDF)">
            <Input
              value={lines[0].description}
              placeholder="What is being billed"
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
                : `This draft was created for ${currency} ${unassignedAmount.toLocaleString()} without a milestone split. Enter the expected amount against its milestones.`}
            />
          )}
          <Table<MilestoneRow>
            dataSource={milestoneRows}
            columns={columns}
            loading={isPOsLoading || isInvoicesLoading}
            pagination={false}
            size="small"
            scroll={{ x: 1555 }}
            style={{ marginBottom: 12 }}
            locale={{ emptyText: 'Assign this PO to SOW milestones before invoicing it.' }}
            summary={() => (
              <Table.Summary.Row>
                <Table.Summary.Cell index={0} colSpan={9}>
                  <Text strong style={{ fontSize: FONT_SIZE.sm }}>Total ({currency})</Text>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={9} align="right">
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <Text type="secondary" style={{ fontSize: FONT_SIZE.xs }}>Available to invoice</Text>
                    <Text strong>{pendingTotal.toLocaleString()}</Text>
                  </div>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={10} align="right">
                  <Text strong style={{ color: COLORS.primary }}>{subtotal.toLocaleString()}</Text>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={11} align="right">
                  <Text strong style={{ color: COLORS.success }}>{receivedTotal.toLocaleString()}</Text>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={12} />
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
              Invoice total: <strong>{currency} {total.toLocaleString()}</strong>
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
      <InvoiceMilestoneAllocationDrawer
        open={allocationOpen}
        invoice={allocationOpen ? invoice : null}
        onClose={() => setAllocationOpen(false)}
        onSaved={onSuccess}
      />
    </Drawer>
  );
}

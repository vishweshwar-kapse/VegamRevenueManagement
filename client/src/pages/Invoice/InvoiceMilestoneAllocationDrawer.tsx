import { useEffect, useMemo, useState } from 'react';
import { Alert, Button, Drawer, Grid, InputNumber, Space, Table, Typography, message } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Invoice, InvoiceLineItem, PO, SOW } from '@/types';
import { invoicesApi } from '@/api/invoices';
import { posApi } from '@/api/pos';
import { sowsApi } from '@/api/sows';
import { COLORS, FONT_SIZE } from '@/constants/theme';
import { useUnsavedChanges } from '@/hooks/useUnsavedChanges';
import { AllocationFigure, MilestoneDetails, invoiceMilestoneColumns, sowMilestoneDetails } from './milestoneTable';
import { AMOUNT_FORMAT } from '@/utils/format';

const { Text } = Typography;
const { useBreakpoint } = Grid;

interface Props {
  open: boolean;
  invoice: Invoice | null;
  onClose: () => void;
  onSaved?: () => void;
}

interface AllocationRow {
  poId: string;
  amount: number;
  milestoneAllocations: { sowId: string; sowMilestoneId: string; amount: number }[];
}

interface MilestoneRow extends MilestoneDetails {
  key: string;
  poId: string;
  sowId: string;
  sowMilestoneId: string;
  poAmount: number;
  invoicedElsewhere: number;
  available: number;       // The most this invoice can take from the milestone
  expectedAmount: number;
  receivedAmount: number;
}

function idOf(value: string | { _id: string }): string {
  return typeof value === 'string' ? value : value._id;
}

export default function InvoiceMilestoneAllocationDrawer({ open, invoice, onClose, onSaved }: Props) {
  const qc = useQueryClient();
  const isMobile = !useBreakpoint().md;
  const [rows, setRows] = useState<AllocationRow[]>([]);
  // Milestones open for editing, with the amount to restore on Cancel.
  const [editing, setEditing] = useState<Record<string, number>>({});
  const { markDirty, confirmClose } = useUnsavedChanges(open, invoice?._id);
  const closeDrawer = () => confirmClose(onClose, Object.keys(editing).length > 0);
  // Amounts are fixed once issued. Only an invoice issued without a milestone split
  // (e.g. from bulk upload) can still be given one.
  const isEditable = !!invoice && invoice.lineItems.some((line) => !line.milestoneAllocations?.length);

  const { data: posResponse, isLoading: isPOsLoading } = useQuery({
    queryKey: ['pos', 'invoice-milestone-allocation', invoice?.customerId],
    queryFn: () => posApi.list({ customerId: idOf(invoice!.customerId), limit: 200 }),
    enabled: open && !!invoice,
  });
  const pos: PO[] = useMemo(() => (posResponse?.data as any)?.data || [], [posResponse]);
  const poById = useMemo(() => new Map(pos.map((po) => [po._id, po])), [pos]);

  const { data: sowsResponse } = useQuery({
    queryKey: ['sows', 'invoice-milestone-allocation', invoice?.customerId],
    queryFn: () => sowsApi.list({ customerId: idOf(invoice!.customerId), limit: 200 }),
    enabled: open && !!invoice,
  });
  const sows: SOW[] = useMemo(() => (sowsResponse?.data as any)?.data || [], [sowsResponse]);
  const sowById = useMemo(() => new Map(sows.map((sow) => [sow._id, sow])), [sows]);

  const { data: invoicesResponse, isLoading: isInvoicesLoading } = useQuery({
    queryKey: ['invoices', 'milestone-allocation-usage', invoice?.customerId],
    queryFn: () => invoicesApi.list({ customerId: idOf(invoice!.customerId), limit: 200 }),
    enabled: open && !!invoice,
  });
  const invoices: Invoice[] = useMemo(() => (invoicesResponse?.data as any)?.data || [], [invoicesResponse]);
  const usedElsewhere = useMemo(() => {
    const used = new Map<string, { amount: number; invoices: string[] }>();
    invoices
      .filter((item) => item._id !== invoice?._id && !['draft', 'cancelled'].includes(item.status))
      .forEach((item) => item.lineItems.forEach((line) => {
        (line.milestoneAllocations || []).forEach((allocation) => {
          const key = `${idOf(line.poId)}:${idOf(allocation.sowId)}:${allocation.sowMilestoneId}`;
          const current = used.get(key) || { amount: 0, invoices: [] };
          used.set(key, {
            amount: current.amount + allocation.amount,
            invoices: [...current.invoices, item.invoiceNumber],
          });
        });
      }));
    return used;
  }, [invoices, invoice?._id]);

  useEffect(() => {
    if (!open || !invoice) return;
    setEditing({});
    setRows(invoice.lineItems.map((line: InvoiceLineItem) => ({
      poId: idOf(line.poId),
      amount: line.amount,
      milestoneAllocations: (line.milestoneAllocations || []).map((allocation) => ({
        sowId: idOf(allocation.sowId),
        sowMilestoneId: allocation.sowMilestoneId,
        amount: allocation.amount,
      })),
    })));
  }, [open, invoice]);

  const mutation = useMutation({
    mutationFn: () => invoicesApi.updateMilestoneAllocations(
      invoice!._id,
      rows.map((row) => ({
        poId: row.poId,
        amount: row.amount,
        milestoneAllocations: row.milestoneAllocations,
      }))
    ),
    onSuccess: () => {
      message.success('Invoice milestone allocations saved');
      qc.invalidateQueries({ queryKey: ['invoices'] });
      qc.invalidateQueries({ queryKey: ['forecast-milestone-breakdown'] });
      qc.invalidateQueries({ queryKey: ['forecasts'] });
      onClose();
      onSaved?.();
    },
    onError: (error: any) => {
      const data = error?.response?.data;
      message.error(data?.message || data?.errors?.[0]?.msg || 'Failed to save milestone allocations');
    },
  });

  const updateAllocation = (poId: string, sowId: string, sowMilestoneId: string, amount: number) => {
    setRows((current) => current.map((row) => {
      if (row.poId !== poId) return row;
      const allocations = new Map(row.milestoneAllocations.map((item) => [
        `${item.sowId}:${item.sowMilestoneId}`,
        item,
      ]));
      const key = `${sowId}:${sowMilestoneId}`;
      if (amount > 0) allocations.set(key, { sowId, sowMilestoneId, amount });
      else allocations.delete(key);
      return { ...row, milestoneAllocations: Array.from(allocations.values()) };
    }));
  };

  const closeRow = (row: MilestoneRow, restore: boolean) => {
    if (restore) updateAllocation(row.poId, row.sowId, row.sowMilestoneId, editing[row.key]);
    setEditing(({ [row.key]: _closed, ...rest }) => rest);
  };

  const milestoneRows: MilestoneRow[] = rows.flatMap((row) => {
    const po = poById.get(row.poId);
    const savedLine = invoice?.lineItems.find((line) => idOf(line.poId) === row.poId);
    return (po?.allocations || []).flatMap((allocation) => {
      const sowId = idOf(allocation.sowId);
      return (allocation.milestoneAllocations || [])
        .filter((item) => item.amount > 0)
        .map((item) => {
          const { sowMilestoneId } = item;
          const key = `${row.poId}:${sowId}:${sowMilestoneId}`;
          const isThis = (entry: { sowId: string | SOW; sowMilestoneId: string }) =>
            idOf(entry.sowId) === sowId && entry.sowMilestoneId === sowMilestoneId;
          const used = usedElsewhere.get(key) || { amount: 0, invoices: [] };
          const expectedAmount = row.milestoneAllocations.find(isThis)?.amount || 0;
          return {
            ...sowMilestoneDetails(sowById.get(sowId), sowMilestoneId),
            key,
            poId: row.poId,
            sowId,
            sowMilestoneId,
            stage: used.amount + expectedAmount > 0 ? 'Invoice' : 'PO',
            poNumber: po?.poNumber || '—',
            invoices: [...used.invoices, ...(invoice && expectedAmount > 0 ? [invoice.invoiceNumber] : [])],
            poAmount: item.amount,
            invoicedElsewhere: used.amount,
            available: Math.max(item.amount - used.amount, 0),
            expectedAmount,
            receivedAmount: savedLine?.milestoneAllocations?.find(isThis)?.receivedAmount || 0,
          };
        })
        .filter((item) => isEditable || item.expectedAmount > 0);
    });
  });

  const currency = invoice?.currency || '';
  const invoiceAmount = rows.reduce((sum, row) => sum + row.amount, 0);
  const assignedTotal = milestoneRows.reduce((sum, row) => sum + row.expectedAmount, 0);
  const receivedTotal = milestoneRows.reduce((sum, row) => sum + row.receivedAmount, 0);
  const isLoading = isPOsLoading || isInvoicesLoading;
  const hasAllocationErrors = rows.some((row) =>
    row.milestoneAllocations.length === 0
    || Math.abs(row.milestoneAllocations.reduce((sum, item) => sum + item.amount, 0) - row.amount) > 0.01
  );

  // Keep the figures on screen; on a phone they would cover the whole table.
  const pinned = isMobile ? undefined : 'right' as const;
  const columns = [
    ...invoiceMilestoneColumns,
    {
      title: `Milestone Allocation (${currency})`,
      key: 'allocation',
      width: 190,
      fixed: pinned,
      render: (_: unknown, row: MilestoneRow) => (
        <div>
          <AllocationFigure label="PO amount" value={row.poAmount} />
          <AllocationFigure label="Invoiced on other invoices" value={row.invoicedElsewhere} />
          <AllocationFigure
            label="Available to invoice"
            value={Math.max(row.available - row.expectedAmount, 0)}
            color={COLORS.primary}
          />
        </div>
      ),
    },
    {
      title: `Expected Amount (${currency})`,
      dataIndex: 'expectedAmount',
      key: 'expectedAmount',
      width: 120,
      fixed: pinned,
      align: 'right' as const,
      render: (value: number, row: MilestoneRow) => row.key in editing ? (
        <InputNumber
          min={0}
          max={row.available}
          precision={2}
          size="small"
          value={value}
          style={{ width: '100%' }}
          onChange={(next) => { markDirty(); updateAllocation(row.poId, row.sowId, row.sowMilestoneId, next ?? 0); }}
        />
      ) : value.toLocaleString(undefined, AMOUNT_FORMAT),
    },
    {
      title: `Received Amount (${currency})`,
      dataIndex: 'receivedAmount',
      key: 'receivedAmount',
      width: 120,
      fixed: pinned,
      align: 'right' as const,
      render: (value: number) => value.toLocaleString(undefined, AMOUNT_FORMAT),
    },
    ...(isEditable ? [{
      title: '',
      key: 'actions',
      width: 80,
      fixed: pinned,
      align: 'center' as const,
      render: (_: unknown, row: MilestoneRow) => row.key in editing ? (
        <Space direction="vertical" size={4}>
          <Button size="small" type="primary" onClick={() => closeRow(row, false)}>Done</Button>
          <Button size="small" onClick={() => closeRow(row, true)}>Cancel</Button>
        </Space>
      ) : (
        <Button
          size="small"
          onClick={() => setEditing((prev) => ({ ...prev, [row.key]: row.expectedAmount }))}
        >
          Edit
        </Button>
      ),
    }] : []),
  ];

  return (
    <Drawer
      title={`${isEditable ? 'Allocate SoW Milestones' : 'SoW Milestones'}: ${invoice?.invoiceNumber ?? ''}`}
      open={open}
      onClose={closeDrawer}
      maskClosable={false}
      width={isMobile ? '100%' : '92vw'}
      destroyOnHidden
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Text
            type={isEditable && hasAllocationErrors ? 'danger' : 'secondary'}
            style={{ fontSize: FONT_SIZE.sm }}
          >
            Allocated: <strong>{currency} {assignedTotal.toLocaleString(undefined, AMOUNT_FORMAT)}</strong> / {currency} {invoiceAmount.toLocaleString(undefined, AMOUNT_FORMAT)}
          </Text>
          <Space>
            <Button onClick={closeDrawer}>{isEditable ? 'Cancel' : 'Close'}</Button>
            {isEditable && (
              <Button
                type="primary"
                loading={mutation.isPending}
                disabled={hasAllocationErrors || isLoading}
                onClick={() => mutation.mutate()}
              >
                Save Allocations
              </Button>
            )}
          </Space>
        </div>
      }
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message={isEditable
          ? 'This invoice was issued without a milestone split. Press Edit on each milestone it bills until the full invoice amount is allocated.'
          : 'This invoice is issued, so its expected amounts cannot be changed.'}
        description={isEditable
          ? 'Check the amounts before saving: they cannot be changed afterwards. The invoice total and PDF stay the same.'
          : 'To record a received amount, close this view and press the pencil on that milestone in the invoice.'}
      />
      <Table<MilestoneRow>
        dataSource={milestoneRows}
        columns={columns}
        loading={isLoading}
        pagination={false}
        size="small"
        scroll={{ x: columns.reduce((sum, column) => sum + (Number(column.width) || 0), 0) }}
        locale={{ emptyText: 'Edit the PO and assign it to SoW milestones first.' }}
        summary={() => (
          <Table.Summary.Row>
            <Table.Summary.Cell index={0} colSpan={invoiceMilestoneColumns.length}>
              <Text strong style={{ fontSize: FONT_SIZE.sm }}>Total ({currency})</Text>
            </Table.Summary.Cell>
            <Table.Summary.Cell index={invoiceMilestoneColumns.length} />
            <Table.Summary.Cell index={invoiceMilestoneColumns.length + 1} align="right">
              <Text strong style={{ color: COLORS.primary }}>{assignedTotal.toLocaleString(undefined, AMOUNT_FORMAT)}</Text>
            </Table.Summary.Cell>
            <Table.Summary.Cell index={invoiceMilestoneColumns.length + 2} align="right">
              <Text strong style={{ color: COLORS.success }}>{receivedTotal.toLocaleString(undefined, AMOUNT_FORMAT)}</Text>
            </Table.Summary.Cell>
            {isEditable && <Table.Summary.Cell index={invoiceMilestoneColumns.length + 3} />}
          </Table.Summary.Row>
        )}
      />
    </Drawer>
  );
}

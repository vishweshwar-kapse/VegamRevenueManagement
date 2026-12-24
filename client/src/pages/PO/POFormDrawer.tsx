import { useState, useEffect, useMemo } from 'react';
import {
  Drawer, Form, Input, Select, Button, Typography, Divider, Tag,
  InputNumber, Table, Space, message, Alert, Grid, Upload, DatePicker,
} from 'antd';
import { UploadOutlined, ExclamationCircleOutlined } from '@ant-design/icons';
import type { UploadFile } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs, { Dayjs } from 'dayjs';
import { posApi, CreatePOPayload } from '@/api/pos';
import { sowsApi } from '@/api/sows';
import { forecastsApi } from '@/api/forecasts';
import { PO, SOW, Customer } from '@/types';
import type { ForecastMilestoneBreakdownItem } from '@/types';
import { useAuthStore } from '@/store/authStore';
import { useFormSelectors } from '@/hooks/useFormSelectors';
import { realizationAfterRecognitionChange } from '@/utils/creditPeriod';
import SectionLabel from '@/components/Form/SectionLabel';
import StatusActivityHistory from '@/components/Activity/StatusActivityHistory';
import { COLORS, FONT_SIZE } from '@/constants/theme';

const { Text } = Typography;
const { useBreakpoint } = Grid;

interface Props {
  open: boolean;
  po: PO | null;
  onClose: () => void;
  onSuccess: () => void;
}

/** What this PO applies to one linked SOW. */
interface AllocationRow {
  sowId: string;
  amount: number;
  milestoneAllocations: { sowMilestoneId: string; amount: number }[];
}

interface MilestoneAllocationRow {
  key: string;
  stage: string;
  forecast: string;
  sow: string;
  paymentMilestone: string;
  invoice: string;
  description: string;
  recognitionDate?: string;
  realizationDate?: string;
  amount: number;
  sowId: string;
  sowMilestoneId: string;
  datesEditable: boolean;
}

/** Dates changed in this drawer but not saved yet, as "YYYY-MM-DD". */
interface MilestoneDates {
  recognitionDate?: string;
  realizationDate?: string;
}

interface MilestoneDateChange {
  sowId: string;
  sowMilestoneId: string;
  recognitionDate: string;
  realizationDate: string;
}

const getId = (value: string | { _id: string }): string => (typeof value === 'string' ? value : value._id);

const toMonth = (date?: string): Dayjs | null => (date ? dayjs(date.slice(0, 10)) : null);

/** Recognition dates are kept as the last Friday of the chosen month. */
function lastFridayOf(month: Dayjs): string {
  const lastDay = month.endOf('month');
  return lastDay.subtract((lastDay.day() + 2) % 7, 'day').format('YYYY-MM-DD');
}

function savedAllocationsOf(po: PO | null): AllocationRow[] {
  return (po?.allocations || []).map((allocation) => ({
    sowId: getId(allocation.sowId),
    amount: allocation.amount,
    milestoneAllocations: (allocation.milestoneAllocations || []).map((item) => ({
      sowMilestoneId: item.sowMilestoneId,
      amount: item.amount,
    })),
  }));
}

/**
 * Spread the PO value over the linked SOWs' milestones, earliest recognition first
 * within each SOW. Amounts this PO already holds are kept as far as the value
 * allows; the rest goes to milestones that other POs have not covered.
 */
function allocatePOValue(
  poValue: number,
  sows: SOW[],
  saved: AllocationRow[],
  coveredByOtherPOs: Map<string, number>,
): AllocationRow[] {
  let remaining = poValue;
  const take = (wanted: number) => {
    const amount = Math.round(Math.max(Math.min(wanted, remaining), 0) * 100) / 100;
    remaining -= amount;
    return amount;
  };
  const savedAmounts = new Map(saved.flatMap((allocation) =>
    allocation.milestoneAllocations.map((item) => [item.sowMilestoneId, item.amount] as const)));
  const rows = sows.map((sow) => ({
    sowId: sow._id,
    items: (sow.milestones || [])
      .filter((milestone) => !!milestone._id)
      .sort((a, b) => (a.recognitionDate || '').localeCompare(b.recognitionDate || ''))
      .map((milestone) => ({
        sowMilestoneId: milestone._id!,
        limit: Number(milestone.amount) - (coveredByOtherPOs.get(milestone._id!) || 0),
        amount: 0,
      })),
  }));
  const items = rows.flatMap((row) => row.items);
  items.forEach((item) => { item.amount = take(savedAmounts.get(item.sowMilestoneId) || 0); });
  items.forEach((item) => { item.amount += take(item.limit - item.amount); });

  return rows.map((row) => ({
    sowId: row.sowId,
    amount: row.items.reduce((sum, item) => sum + item.amount, 0),
    milestoneAllocations: row.items.map(({ sowMilestoneId, amount }) => ({ sowMilestoneId, amount })),
  }));
}

const pendingOf = (sow: SOW): number => Math.max((sow.totalValue || 0) - (sow.signedValue || 0), 0);

export default function POFormDrawer({ open, po, onClose, onSuccess }: Props) {
  const qc = useQueryClient();
  const screens = useBreakpoint();
  const isMobile = !screens.md;
  const [form] = Form.useForm();
  const isEdit = !!po;
  const currentUser = useAuthStore((s) => s.user);

  const {
    customers,
    plants,
    selectedCustomerId, setSelectedCustomerId,
    selectedPlantId, setSelectedPlantId,
    creditPeriodDays,
    resetSelectors,
  } = useFormSelectors({ open });

  const [linkedSOWIds, setLinkedSOWIds] = useState<string[]>([]);
  const [dateEdits, setDateEdits] = useState<Record<string, MilestoneDates>>({});
  const [uploadFiles, setUploadFiles] = useState<UploadFile[]>([]);

  const poValue = Form.useWatch('poValue', form) ?? 0;

  // The site's currency, falling back to the customer default. A SoW saved without
  // a currency of its own is taken to be in it.
  const defaultCurrency = useMemo(() => {
    const plant = plants.find((p) => p._id === selectedPlantId);
    const customer = customers.find((c) => c._id === selectedCustomerId);
    return plant?.currency || customer?.defaultCurrency || 'USD';
  }, [plants, customers, selectedPlantId, selectedCustomerId]);

  // SOWs available to link — only those of the selected customer.
  const { data: sowsData } = useQuery({
    queryKey: ['sows', 'for-po', selectedCustomerId],
    queryFn: () => sowsApi.list({ customerId: selectedCustomerId, limit: 200 }),
    enabled: open && !!selectedCustomerId,
  });
  const availableSOWs: SOW[] = useMemo(() => (sowsData?.data as any)?.data || [], [sowsData]);
  const sowById = useMemo(() => {
    const m = new Map<string, SOW>();
    availableSOWs.forEach((s) => m.set(s._id, s));
    return m;
  }, [availableSOWs]);
  const selectedSOWs = useMemo(
    () => linkedSOWIds.map((id) => sowById.get(id)).filter((sow): sow is SOW => !!sow),
    [linkedSOWIds, sowById],
  );
  const sowCurrencyOf = (sow: SOW): string => sow.currency || defaultCurrency;
  // A PO is in the currency of its SoWs (all one currency), like its invoices.
  const currency = selectedSOWs.length ? sowCurrencyOf(selectedSOWs[0]) : (po?.currency || defaultCurrency);

  // Other POs of the customer, to know what they already cover on each milestone.
  const { data: customerPOsData, isLoading: isCustomerPOsLoading } = useQuery({
    queryKey: ['pos', 'for-po', selectedCustomerId],
    queryFn: () => posApi.list({ customerId: selectedCustomerId, limit: 200 }),
    enabled: open && !!selectedCustomerId,
  });

  // Milestone amounts are not typed in: a saved PO keeps its amounts until its value
  // or linked SOWs change, and then they are worked out from the PO value.
  const allocations: AllocationRow[] = useMemo(() => {
    const saved = savedAllocationsOf(po);
    const isUnchanged = !!po
      && Number(poValue) === Number(po.poValue)
      && saved.length === linkedSOWIds.length
      && saved.every((allocation) =>
        linkedSOWIds.includes(allocation.sowId)
        && Math.abs(allocation.milestoneAllocations.reduce((s, i) => s + i.amount, 0) - allocation.amount) <= 0.01);
    if (isUnchanged) return saved;

    const covered = new Map<string, number>();
    ((customerPOsData?.data?.data || []) as PO[])
      .filter((other) => other._id !== po?._id && other.status !== 'cancelled')
      .flatMap((other) => other.allocations || [])
      .flatMap((allocation) => allocation.milestoneAllocations || [])
      .forEach((item) => covered.set(item.sowMilestoneId, (covered.get(item.sowMilestoneId) || 0) + item.amount));
    return allocatePOValue(Number(poValue) || 0, selectedSOWs, saved, covered);
  }, [po, poValue, linkedSOWIds, selectedSOWs, customerPOsData]);

  // SoWs offered for linking: the selected site's (or, with no site, the customer's),
  // not cancelled, and not already on another live PO. SoWs this PO already links stay listed.
  const selectableSOWs = useMemo(() => {
    const onOtherPO = new Set(
      ((customerPOsData?.data?.data || []) as PO[])
        .filter((other) => other._id !== po?._id && other.status !== 'cancelled')
        .flatMap((other) => (other.allocations || []).map((allocation) => getId(allocation.sowId as any)))
    );
    return availableSOWs.filter((sow) => {
      if (linkedSOWIds.includes(sow._id)) return true;
      if (selectedPlantId && (!sow.plantId || getId(sow.plantId as any) !== selectedPlantId)) return false;
      if (sow.status === 'cancelled') return false;
      // Once a SoW is linked, only SoWs in its currency can join it.
      if (linkedSOWIds.length && sowCurrencyOf(sow) !== currency) return false;
      return !onOtherPO.has(sow._id);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [availableSOWs, customerPOsData, po, linkedSOWIds, selectedPlantId, currency, defaultCurrency]);

  const selectedForecastIds = useMemo(
    () => Array.from(new Set(selectedSOWs.flatMap((sow) => {
      if (!sow.forecastId) return [];
      return [typeof sow.forecastId === 'string' ? sow.forecastId : sow.forecastId._id];
    }))),
    [selectedSOWs],
  );
  const {
    data: milestoneBreakdownItems = [],
    isLoading: isMilestoneBreakdownLoading,
    isError: isMilestoneBreakdownError,
  } = useQuery({
    queryKey: ['forecast-milestone-breakdown', 'for-po', selectedForecastIds],
    queryFn: async () => {
      const responses = await Promise.all(
        selectedForecastIds.map((forecastId) => forecastsApi.milestoneBreakdown(forecastId)),
      );
      return responses.flatMap((response) =>
        ((response.data as any)?.data?.items || []) as ForecastMilestoneBreakdownItem[],
      );
    },
    enabled: open && selectedForecastIds.length > 0,
  });

  // ── Populate on open / mode change ──────────────────────────────────────────
  useEffect(() => {
    if (!open) return;
    setDateEdits({});

    if (po) {
      const cId = typeof po.customerId === 'string' ? po.customerId : (po.customerId as Customer)._id;
      const pId = po.plantId
        ? (typeof po.plantId === 'string' ? po.plantId : (po.plantId as any)._id)
        : undefined;

      setSelectedCustomerId(cId);
      if (pId) setSelectedPlantId(pId);

      setLinkedSOWIds(savedAllocationsOf(po).map((allocation) => allocation.sowId));
      setUploadFiles([]);

      form.setFieldsValue({
        customerId: cId,
        plantId: pId,
        poNumber: po.poNumber,
        poDate: po.poDate ? dayjs(po.poDate) : null,
        poValue: po.poValue,
        status: po.status,
        notes: po.notes,
      });
    } else {
      form.resetFields();
      resetSelectors();
      setLinkedSOWIds([]);
      setUploadFiles([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, po]);

  // ── Milestone rows ──────────────────────────────────────────────────────────

  const updateMilestoneDates = (milestoneId: string, dates: MilestoneDates) =>
    setDateEdits((prev) => ({ ...prev, [milestoneId]: { ...prev[milestoneId], ...dates } }));

  const allocatedTotal = allocations.reduce((s, a) => s + (a.amount || 0), 0);
  const allocationMismatch = poValue > 0 && allocatedTotal !== poValue;

  const milestoneRows: MilestoneAllocationRow[] = allocations.flatMap((allocation) => {
    const sow = sowById.get(allocation.sowId);
    if (!sow) return [];
    const forecast = sow.forecastId && typeof sow.forecastId !== 'string'
      ? sow.forecastId.forecastId
      : '—';

    return (sow.milestones || []).flatMap((milestone) => {
      if (!milestone._id) return [];
      const currentAllocation = allocation.milestoneAllocations.find(
        (item) => item.sowMilestoneId === milestone._id,
      );
      const relatedBreakdown = milestoneBreakdownItems.filter((item) =>
        item.sowId === sow._id && item.sowMilestoneId === milestone._id,
      );
      const stage = relatedBreakdown.some((item) => item.stage === 'invoiced')
        ? 'Invoice'
        : relatedBreakdown.some((item) => item.stage === 'po_only')
          ? 'PO'
          : 'SoW';
      const invoices = Array.from(new Set(
        relatedBreakdown.map((item) => item.invoiceNumber).filter((value): value is string => !!value),
      )).join(', ');

      return [{
        key: `${sow._id}:${milestone._id}`,
        stage,
        forecast,
        sow: sow.sowId,
        paymentMilestone: milestone.forecastMilestoneId || milestone.milestoneNo || '—',
        invoice: invoices || '—',
        description: milestone.description,
        recognitionDate: dateEdits[milestone._id]?.recognitionDate ?? milestone.recognitionDate,
        realizationDate: dateEdits[milestone._id]?.realizationDate ?? milestone.realizationDate,
        amount: Number(currentAllocation?.amount || 0),
        sowId: sow._id,
        sowMilestoneId: milestone._id,
        // The server only lets the SOW's owner or a finance admin change its milestones.
        datesEditable: currentUser?.role === 'finance_admin' || getId(sow.ownerId) === currentUser?._id,
      }];
    });
  });

  // ── Mutation ────────────────────────────────────────────────────────────────

  const mutation = useMutation({
    mutationFn: async ({ payload, dateChanges }: { payload: CreatePOPayload; dateChanges: MilestoneDateChange[] }) => {
      // Dates live on the SOW milestone. Save them first: if one is rejected, the PO
      // is not created yet and saving again is safe.
      for (const { sowId, sowMilestoneId, ...dates } of dateChanges) {
        await sowsApi.updateMilestone(sowId, sowMilestoneId, dates);
      }
      const resp = isEdit
        ? await posApi.update(po!._id, payload)
        : await posApi.create(payload);

      const savedId = (resp.data as any)?.data?._id;
      const files = uploadFiles.map((f) => f.originFileObj).filter(Boolean) as File[];
      if (savedId && files.length > 0) {
        await posApi.uploadDocuments(savedId, files);
      }
      return resp;
    },
    onSuccess: () => {
      message.success(isEdit ? 'PO updated' : 'PO registered');
      onSuccess();
    },
    onError: (err: any) => {
      const data = err?.response?.data;
      message.error(data?.message || data?.errors?.[0]?.msg || 'Failed to save PO');
    },
    // Also after a failure, since milestone dates may already have been saved.
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['pos'] });
      qc.invalidateQueries({ queryKey: ['sows'] });
      qc.invalidateQueries({ queryKey: ['forecasts'] });
      qc.invalidateQueries({ queryKey: ['forecast-milestone-breakdown'] });
      qc.invalidateQueries({ queryKey: ['dashboard-summary'] });
    },
  });

  const handleFinish = (values: any) => {
    const validAllocations = allocations.filter((a) => a.amount > 0);
    if (validAllocations.length === 0) {
      message.error('Link at least one SOW with milestones that other POs have not fully covered');
      return;
    }
    if (validAllocations.some((allocation) => {
      const sow = sowById.get(allocation.sowId);
      const milestoneTotal = allocation.milestoneAllocations.reduce((sum, item) => sum + item.amount, 0);
      return !sow?.milestones?.length || Math.abs(milestoneTotal - allocation.amount) > 0.01;
    })) {
      message.error('Every linked SOW must have milestones for this PO to cover');
      return;
    }

    const payload: CreatePOPayload = {
      poNumber: values.poNumber,
      customerId: values.customerId,
      plantId: values.plantId || undefined,
      poDate: values.poDate.format('YYYY-MM-DD'),
      poValue: Number(values.poValue),
      allocations: validAllocations,
      notes: values.notes,
    };

    const changedRows = milestoneRows.filter((row) => !!dateEdits[row.sowMilestoneId]);
    if (changedRows.some((row) => !row.recognitionDate || !row.realizationDate)) {
      message.error('Set both the recognition and realization month for each milestone you changed');
      return;
    }
    const dateChanges = changedRows.map((row) => ({
      sowId: row.sowId,
      sowMilestoneId: row.sowMilestoneId,
      recognitionDate: row.recognitionDate!.slice(0, 10),
      realizationDate: row.realizationDate!.slice(0, 10),
    }));

    mutation.mutate({ payload, dateChanges });
  };

  // ── Allocation table ──────────────────────────────────────────────────────────

  const allocationColumns = [
    {
      title: 'Stage',
      dataIndex: 'stage',
      key: 'stage',
      width: 90,
      render: (stage: string) => <Tag>{stage}</Tag>,
    },
    {
      title: 'Forecast',
      dataIndex: 'forecast',
      key: 'forecast',
      width: 120,
    },
    {
      title: 'SoW',
      dataIndex: 'sow',
      key: 'sow',
      width: 120,
      render: (sow: string) => <Text code>{sow}</Text>,
    },
    {
      title: 'Payment Milestone',
      dataIndex: 'paymentMilestone',
      key: 'paymentMilestone',
      width: 150,
    },
    {
      title: 'Invoice',
      dataIndex: 'invoice',
      key: 'invoice',
      width: 130,
    },
    {
      title: 'Description',
      dataIndex: 'description',
      key: 'description',
      width: 200,
    },
    {
      title: 'Recognition',
      dataIndex: 'recognitionDate',
      key: 'recognitionDate',
      width: 140,
      render: (value: string | undefined, row: MilestoneAllocationRow) => row.datesEditable ? (
        <DatePicker
          picker="month"
          size="small"
          format="MMM YYYY"
          allowClear={false}
          value={toMonth(value)}
          onChange={(month) => {
            if (!month) return;
            // Realization follows the recognition month plus the credit period, unless set by hand.
            const realization = realizationAfterRecognitionChange(
              toMonth(value), month, toMonth(row.realizationDate), creditPeriodDays, 'month',
            );
            updateMilestoneDates(row.sowMilestoneId, {
              recognitionDate: lastFridayOf(month),
              ...(realization ? { realizationDate: realization.format('YYYY-MM-DD') } : {}),
            });
          }}
        />
      ) : toMonth(value)?.format('MMM YYYY') ?? '—',
    },
    {
      title: 'Realization',
      dataIndex: 'realizationDate',
      key: 'realizationDate',
      width: 140,
      render: (value: string | undefined, row: MilestoneAllocationRow) => row.datesEditable ? (
        <DatePicker
          picker="month"
          size="small"
          format="MMM YYYY"
          allowClear={false}
          value={toMonth(value)}
          onChange={(month) => month && updateMilestoneDates(row.sowMilestoneId, {
            realizationDate: month.startOf('month').format('YYYY-MM-DD'),
          })}
        />
      ) : toMonth(value)?.format('MMM YYYY') ?? '—',
    },
    {
      title: `Amount (${currency})`,
      dataIndex: 'amount',
      key: 'amount',
      width: 150,
      align: 'right' as const,
      render: (amount: number) => amount.toLocaleString(),
    },
  ];

  // ─────────────────────────────────────────────────────────────────────────────

  return (
    <Drawer
      title={isEdit ? `Edit PO: ${po?.poNumber}` : 'Register Purchase Order'}
      open={open}
      onClose={onClose}
      maskClosable={false}
      width={isMobile ? '100%' : '92vw'}
      destroyOnHidden
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>
            Allocated: <strong>{currency} {allocatedTotal.toLocaleString()}</strong>
            {poValue > 0 && <> / {currency} {Number(poValue).toLocaleString()}</>}
          </Text>
          <Space>
            <Button onClick={onClose}>Cancel</Button>
            <Button type="primary" loading={mutation.isPending} disabled={isCustomerPOsLoading} onClick={() => form.submit()}>
              {isEdit ? 'Save Changes' : 'Register PO'}
            </Button>
          </Space>
        </div>
      }
    >
      <Form form={form} layout="vertical" onFinish={handleFinish} requiredMark="optional">
        {/* ── Customer & Site ─────────────────────────────────────────── */}
        <SectionLabel>Customer & Site</SectionLabel>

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
              setLinkedSOWIds([]);
              setDateEdits({});
              form.setFieldsValue({ plantId: undefined });
            }}
          />
        </Form.Item>

        <Form.Item name="plantId" label="Site" extra="Optional — the site that issued this PO">
          <Select
            showSearch
            allowClear
            placeholder="Select site (optional)"
            disabled={isEdit || !selectedCustomerId}
            options={plants.map((p) => ({ value: p._id, label: `${p.plantName} (${p.plantCode})` }))}
            filterOption={(input, option) =>
              String(option?.label).toLowerCase().includes(input.toLowerCase())
            }
            onChange={(id) => {
              setSelectedPlantId(id || '');
              // Drop linked SoWs that belong to another site.
              if (id) {
                setLinkedSOWIds((current) => current.filter((sowId) => {
                  const sow = sowById.get(sowId);
                  return !!sow?.plantId && getId(sow.plantId as any) === id;
                }));
              }
            }}
          />
        </Form.Item>

        {selectedCustomerId && (
          <Alert
            type="info"
            showIcon={false}
            style={{ marginBottom: 16, padding: '6px 12px' }}
            message={
              <Text style={{ fontSize: FONT_SIZE.sm }}>
                Currency for this PO: <Tag color="blue">{currency}</Tag>
                <Text type="secondary" style={{ marginLeft: 4 }}>
                  {selectedSOWs.length
                    ? '(from the linked SoWs; invoices will use it too)'
                    : '(set by the SoWs you link)'}
                </Text>
              </Text>
            }
          />
        )}

        {/* ── PO Details ──────────────────────────────────────────────── */}
        <SectionLabel>PO Details</SectionLabel>

        <Form.Item name="poNumber" label="Customer PO Number" rules={[{ required: true, message: 'PO number is required' }]}>
          <Input placeholder="e.g. 4500012345" maxLength={100} />
        </Form.Item>

        <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 12 }}>
          <Form.Item name="poDate" label="PO Date" rules={[{ required: true, message: 'PO date is required' }]}>
            <DatePicker style={{ width: '100%' }} format="DD MMM YYYY" />
          </Form.Item>

          <Form.Item
            name="poValue"
            label="Approved PO Value"
            rules={[{ required: true, message: 'Enter the approved amount' }]}
            extra="Amount approved by the customer on this PO"
          >
            <InputNumber
              min={0}
              precision={0}
              style={{ width: '100%' }}
              addonBefore={currency}
              placeholder="0"
            />
          </Form.Item>
        </div>

        {isEdit && (
          <Form.Item name="status" label="Status" style={{ maxWidth: 220 }}>
            <Select
              options={[
                { value: 'open',      label: 'Open' },
                { value: 'partial',   label: 'Partial' },
                { value: 'closed',    label: 'Closed' },
                { value: 'cancelled', label: 'Cancelled' },
              ]}
            />
          </Form.Item>
        )}

        {/* ── Documents ───────────────────────────────────────────────── */}
        <SectionLabel>Documents</SectionLabel>
        <Text type="secondary" style={{ fontSize: FONT_SIZE.sm, display: 'block', marginBottom: 12 }}>
          Attach the PO copy and any annexures (PDF or Word). You can select multiple files.
        </Text>

        <Upload
          accept=".pdf,.doc,.docx"
          multiple
          beforeUpload={() => false}
          fileList={uploadFiles}
          onChange={({ fileList }) => setUploadFiles(fileList)}
          onRemove={(file) => setUploadFiles((prev) => prev.filter((f) => f.uid !== file.uid))}
        >
          <Button icon={<UploadOutlined />}>Select Files (PDF / Word)</Button>
        </Upload>

        {/* ── SOW Allocation ──────────────────────────────────────────── */}
        <SectionLabel>
          Link to SOWs
          <Tag style={{ marginLeft: 8, fontWeight: 400, textTransform: 'none', letterSpacing: 0 }}>
            {allocations.length}
          </Tag>
        </SectionLabel>
        <Text type="secondary" style={{ fontSize: FONT_SIZE.sm, display: 'block', marginBottom: 12 }}>
          Choose the SoWs this PO confirms. The PO value is applied to their milestones automatically, earliest first.
          You can change the recognition and realization months; they also update the SoW and Forecast.
        </Text>

        <Select
          mode="multiple"
          showSearch
          allowClear
          placeholder={selectedCustomerId ? 'Select SOWs to allocate' : 'Select a customer first'}
          disabled={!selectedCustomerId}
          style={{ width: '100%', marginBottom: 12 }}
          value={linkedSOWIds}
          onChange={setLinkedSOWIds}
          notFoundContent={selectedCustomerId ? 'No SoWs without a PO for this site' : undefined}
          options={selectableSOWs.map((s) => ({
            value: s._id,
            searchLabel: `${s.sowId} ${s.title}`.toLowerCase(),
            label: (
              <span>
                <Text code style={{ fontSize: FONT_SIZE.sm }}>{s.sowId}</Text>
                <span style={{ marginLeft: 6 }}>{s.title}</span>
                <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, marginLeft: 6 }}>
                  pending {sowCurrencyOf(s)} {pendingOf(s).toLocaleString()}
                </Text>
              </span>
            ),
          }))}
          filterOption={(input, option: any) =>
            (option?.searchLabel ?? '').includes(input.toLowerCase())
          }
        />

        {allocations.length > 0 && (
          <>
            {isMilestoneBreakdownError && (
              <Alert
                type="error"
                showIcon
                message="Could not load linked invoice details"
                description="The PO milestone rows are still available, but invoice associations could not be displayed."
                style={{ marginBottom: 12 }}
              />
            )}
            <Table<MilestoneAllocationRow>
              dataSource={milestoneRows}
              columns={allocationColumns}
              loading={isMilestoneBreakdownLoading || isCustomerPOsLoading}
              pagination={false}
              size="small"
              scroll={{ x: 1250 }}
              style={{ marginBottom: 12 }}
              summary={() => (
                <Table.Summary.Row>
                  <Table.Summary.Cell index={0} colSpan={8}>
                    <Text strong style={{ fontSize: FONT_SIZE.sm }}>Total Amount</Text>
                  </Table.Summary.Cell>
                  <Table.Summary.Cell index={8} align="right">
                    <Text strong style={{ color: COLORS.primary }}>
                      {currency} {allocatedTotal.toLocaleString()}
                    </Text>
                  </Table.Summary.Cell>
                </Table.Summary.Row>
              )}
            />
          </>
        )}

        {allocationMismatch && (
          <Alert
            type="warning"
            showIcon
            icon={<ExclamationCircleOutlined />}
            style={{ marginBottom: 16 }}
            message="Allocated total does not match the PO value"
            description={
              <Text style={{ fontSize: FONT_SIZE.sm }}>
                {currency} {allocatedTotal.toLocaleString()} is allocated of a {currency}{' '}
                {Number(poValue).toLocaleString()} PO
                {allocatedTotal > poValue
                  ? ` (${(allocatedTotal - poValue).toLocaleString()} over).`
                  : ` (${(poValue - allocatedTotal).toLocaleString()} unallocated).`}{' '}
                You can still save.
              </Text>
            }
          />
        )}

        {/* ── Notes ───────────────────────────────────────────────────── */}
        <Divider style={{ margin: '16px 0 12px' }} />
        <Form.Item name="notes" label="Notes">
          <Input.TextArea rows={2} placeholder="Any additional context for this PO…" maxLength={500} showCount />
        </Form.Item>
      </Form>
      {po && <StatusActivityHistory entityType="po" entityId={po._id} />}
    </Drawer>
  );
}

import { useState, useEffect } from 'react';
import {
  Drawer, Form, Input, Select, Button, Typography, Divider, Tag, DatePicker,
  InputNumber, Table, Space, message, Alert, Grid, Popconfirm, Tooltip, Modal,
} from 'antd';
import { PlusOutlined, DeleteOutlined, EditOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs, { Dayjs } from 'dayjs';
import { forecastsApi, CreateForecastPayload } from '@/api/forecasts';
import { sowsApi } from '@/api/sows';
import { posApi } from '@/api/pos';
import {
  Forecast, Entity, Customer, CustomerPlant, Currency, ForecastDistribution,
  ForecastMilestoneBreakdown, ForecastMilestoneBreakdownItem, ForecastMilestoneStage, ForecastStatus, SOW,
} from '@/types';
import { useFormSelectors } from '@/hooks/useFormSelectors';
import { useUnsavedChanges } from '@/hooks/useUnsavedChanges';
import { realizationAfterRecognitionChange, disableBeforeRecognition } from '@/utils/creditPeriod';
import SectionLabel from '@/components/Form/SectionLabel';
import CurrencyField from '@/components/Form/CurrencyField';
import StatusActivityHistory from '@/components/Activity/StatusActivityHistory';
import { COLORS, FONT_SIZE, FORECAST_STATUS_LABELS, FORECAST_STATUS_FULL_FORMS } from '@/constants/theme';
import { AMOUNT_FORMAT } from '@/utils/format';

const { Text } = Typography;
const { useBreakpoint } = Grid;

interface Props {
  open: boolean;
  forecast: Forecast | null;
  onClose: () => void;
  /** Receives the saved forecast's FY so the list can switch to it */
  onSuccess: (savedFy?: string) => void;
}

interface RevenueEntryRow {
  milestoneId?: string;
  recognitionMonth: Dayjs | null;
  realizationDate: Dayjs | null;
  amount: number | null;
}

interface BreakdownDraft {
  key: string;
  amount: number;
  description: string;
  recognitionMonth: Dayjs | null;
  realizationMonth: Dayjs | null;
}

function getRecognitionDate(month: Dayjs | null): string | null {
  if (!month) return null;
  const lastDay = month.endOf('month');
  const daysSinceFriday = (lastDay.day() + 2) % 7;
  return lastDay.subtract(daysSinceFriday, 'day').format('YYYY-MM-DD');
}

function getRealizationDate(month: Dayjs | null): string | null {
  return month?.startOf('month').format('YYYY-MM-DD') ?? null;
}

/** A forecast's revenue entries as editable rows, in date order (recognition, then realization). */
function toRevenueEntryRows(forecast: Forecast): RevenueEntryRow[] {
  return [...(forecast.revenueEntries || [])]
    .sort((a, b) => a.recognitionDate.localeCompare(b.recognitionDate) || a.realizationDate.localeCompare(b.realizationDate))
    .map((entry) => ({
      milestoneId: entry.milestoneId,
      recognitionMonth: dayjs(entry.recognitionDate.slice(0, 10)),
      realizationDate: dayjs(entry.realizationDate.slice(0, 10)).startOf('month'),
      amount: entry.amount,
    }));
}

/** Rows in date order (recognition, then realization), as they are once saved. */
function inDateOrder(rows: RevenueEntryRow[]): RevenueEntryRow[] {
  return [...rows].sort((a, b) =>
    (a.recognitionMonth?.valueOf() ?? Number.MAX_SAFE_INTEGER) - (b.recognitionMonth?.valueOf() ?? Number.MAX_SAFE_INTEGER)
    || (a.realizationDate?.valueOf() ?? Number.MAX_SAFE_INTEGER) - (b.realizationDate?.valueOf() ?? Number.MAX_SAFE_INTEGER));
}

function getFYQuarter(month: Dayjs | null): { fy: string; quarter: string } | null {
  if (!month) return null;
  const year = month.year();
  const monthNumber = month.month() + 1;
  const fyStart = monthNumber >= 4 ? year : year - 1;
  const quarter = Math.floor(((monthNumber + 8) % 12) / 3) + 1;
  return {
    fy: `FY${String(fyStart).slice(-2)}-${String(fyStart + 1).slice(-2)}`,
    quarter: `Q${quarter}`,
  };
}

function legacyTotal(distributions: ForecastDistribution[] = []) {
  return distributions.reduce((sum, d) => sum + d.total, 0);
}

function getId(value: string | { _id: string }): string {
  return typeof value === 'string' ? value : value._id;
}

// ── Mobile card for one revenue entry ────────────────────────────────────────

interface RevenueEntryCardProps {
  row: RevenueEntryRow;
  index: number;
  currency: Currency;
  updateEntry: (index: number, field: 'recognitionMonth' | 'realizationDate' | 'amount', value: Dayjs | number | null) => void;
  removeEntry: (index: number) => void;
}

function RevenueEntryCard({ row, index, currency, updateEntry, removeEntry }: RevenueEntryCardProps) {
  const period = getFYQuarter(row.recognitionMonth);
  return (
    <div style={{
      background: COLORS.bgSubtle,
      border: `1px solid ${COLORS.borderLight}`,
      borderRadius: 8,
      padding: '10px 12px',
      marginBottom: 10,
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <div>
          <Text strong>{row.milestoneId || 'Number assigned on save'}</Text>
          <Text type="secondary" style={{ display: 'block', fontSize: FONT_SIZE.xs }}>
            {period ? `${period.fy} · ${period.quarter}` : 'Select invoice submission month'}
          </Text>
        </div>
        <Button size="small" danger icon={<DeleteOutlined />} onClick={() => removeEntry(index)} />
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 8 }}>
        <div>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, display: 'block', marginBottom: 3 }}>
            <Text>Recognition</Text>
            <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, display: 'block' }}>(Invoice submission month)</Text>
          </Text>
          <DatePicker
            picker="month"
            value={row.recognitionMonth}
            format="MMM YYYY"
            style={{ width: '100%' }}
            onChange={(value) => updateEntry(index, 'recognitionMonth', value)}
          />
        </div>
        <div>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, display: 'block', marginBottom: 3 }}>
            <Text>Realization</Text>
            <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, display: 'block' }}>(Cash in Bank)</Text>
          </Text>
          <DatePicker
            picker="month"
            value={row.realizationDate}
            disabledDate={disableBeforeRecognition(row.recognitionMonth, 'month')}
            format="MMM YYYY"
            style={{ width: '100%' }}
            onChange={(value) => updateEntry(index, 'realizationDate', value)}
          />
        </div>
      </div>
      <div>
        <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, display: 'block', marginBottom: 3 }}>Amount ({currency})</Text>
        <InputNumber
          value={row.amount}
          min={0}
          precision={0}
          style={{ width: '100%' }}
          onChange={(value) => updateEntry(index, 'amount', value)}
        />
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────

export default function ForecastFormDrawer({ open, forecast, onClose, onSuccess }: Props) {
  const qc = useQueryClient();
  const screens = useBreakpoint();
  const isMobile = !screens.md;
  const isEdit = !!forecast;

  const [form] = Form.useForm();
  const [revenueEntries, setRevenueEntries] = useState<RevenueEntryRow[]>([]);
  // The status the milestones give it; a cancelled Forecast that is reopened is worked out again on save.
  const automaticStatus: ForecastStatus = forecast && forecast.status !== 'forecast_cancelled'
    ? forecast.status
    : 'forecast_projected';
  const [editingBreakdown, setEditingBreakdown] = useState<BreakdownDraft | null>(null);
  const { markDirty, confirmClose } = useUnsavedChanges(open, forecast?._id);
  const [savingBreakdownKey, setSavingBreakdownKey] = useState<string | null>(null);
  const [addMilestoneOpen, setAddMilestoneOpen] = useState(false);
  const [newMilestoneAmount, setNewMilestoneAmount] = useState<number | null>(null);
  const [newMilestoneRecognitionMonth, setNewMilestoneRecognitionMonth] = useState<Dayjs | null>(null);
  const [newMilestoneRealizationMonth, setNewMilestoneRealizationMonth] = useState<Dayjs | null>(null);
  const [newMilestoneSOWId, setNewMilestoneSOWId] = useState<string | undefined>(undefined);
  const [newMilestoneSOWDescription, setNewMilestoneSOWDescription] = useState('');
  const [linkSOWByKey, setLinkSOWByKey] = useState<Record<string, string>>({});
  const { data: breakdownResponse, isLoading: isBreakdownLoading } = useQuery({
    queryKey: ['forecast-milestone-breakdown', forecast?._id],
    queryFn: () => forecastsApi.milestoneBreakdown(forecast!._id),
    enabled: open && !!forecast?._id,
  });
  const breakdown = (breakdownResponse?.data as any)?.data as ForecastMilestoneBreakdown | undefined;
  const forecastCustomerId = forecast
    ? (typeof forecast.customerId === 'string'
      ? forecast.customerId
      : forecast.customerId._id)
    : undefined;
  const forecastPlantId = forecast
    ? (typeof forecast.plantId === 'string'
      ? forecast.plantId
      : forecast.plantId._id)
    : undefined;
  const { data: linkedSOWsResponse } = useQuery({
    queryKey: ['sows', 'forecast-milestone-options', forecastCustomerId, forecastPlantId],
    queryFn: () => sowsApi.list({
      customerId: forecastCustomerId,
      plantId: forecastPlantId,
      limit: 200,
    }),
    enabled: open && !!forecastCustomerId && !!forecastPlantId,
  });
  const validSOWs = ((linkedSOWsResponse?.data as any)?.data as SOW[] | undefined || [])
    .filter((sow) => {
      if (!forecast) return false;
      const linkedForecastId = typeof sow.forecastId === 'string'
        ? sow.forecastId
        : sow.forecastId?._id;
      return !linkedForecastId || linkedForecastId === forecast._id;
    });
  const {
    entities, defaultEntity,
    customers, plants,
    selectedCustomerId, setSelectedCustomerId,
    selectedPlantId, setSelectedPlantId,
    setCurrency,
    realizationRule,
    resetSelectors,
  } = useFormSelectors({ open });

  // The site's currency, else the customer's default, is suggested. The user may choose
  // another, on edit only while none of the forecast's SoWs is on a PO.
  const sitePlantCurrency = plants.find((p) => p._id === selectedPlantId)?.currency;
  const defaultCurrency: Currency = (sitePlantCurrency
    || customers.find((c) => c._id === selectedCustomerId)?.defaultCurrency
    || 'USD') as Currency;
  const [currencyOverride, setCurrencyOverride] = useState<Currency | undefined>(undefined);
  useEffect(() => { setCurrencyOverride(undefined); }, [open, selectedPlantId]);
  const savedCurrency = isEdit ? forecast?.currency : undefined;
  const currency: Currency = currencyOverride || savedCurrency || defaultCurrency;
  const currencyLocked = isEdit && (forecast?.linkedPOIds?.length ?? 0) > 0;

  // Pre-select default entity in create mode
  useEffect(() => {
    if (open && !isEdit && defaultEntity && !form.getFieldValue('entityId')) {
      form.setFieldsValue({ entityId: defaultEntity._id });
    }
  }, [open, isEdit, defaultEntity, form]);

  // Populate form in edit mode / reset in create mode
  useEffect(() => {
    if (open && forecast) {
      const cId = typeof forecast.customerId === 'string'
        ? forecast.customerId
        : (forecast.customerId as Customer)._id;
      const pId = typeof forecast.plantId === 'string'
        ? forecast.plantId
        : (forecast.plantId as CustomerPlant)._id;
      const eId = forecast.entityId
        ? (typeof forecast.entityId === 'string' ? forecast.entityId : (forecast.entityId as Entity)._id)
        : undefined;

      setSelectedCustomerId(cId);
      setSelectedPlantId(pId);
      setCurrency(forecast.currency);
      setRevenueEntries(toRevenueEntryRows(forecast));
      form.setFieldsValue({
        entityId: eId,
        customerId: cId,
        plantId: pId,
        title: forecast.title,
        description: forecast.description,
        forecastDate: forecast.forecastDate ? dayjs(forecast.forecastDate) : null,
        status: forecast.status,
        notes: forecast.notes,
        projection: forecast.projection,
      });
    } else if (open && !forecast) {
      form.resetFields();
      resetSelectors();
      setRevenueEntries([]);
    }
  }, [open, forecast, form]);

  const mutation = useMutation({
    mutationFn: (payload: CreateForecastPayload) =>
      isEdit
        ? forecastsApi.update(forecast!._id, payload)
        : forecastsApi.create(payload),
    onSuccess: (response) => {
      message.success(isEdit ? 'Forecast updated' : 'Forecast created');
      qc.invalidateQueries({ queryKey: ['forecasts'] });
      qc.invalidateQueries({ queryKey: ['dashboard-summary'] });
      onSuccess(response.data.data?.fy);
    },
    onError: (err: any) => {
      const data = err?.response?.data;
      message.error(data?.message || data?.errors?.[0]?.msg || 'Failed to save forecast');
    },
  });

  const hasRevenueEntries = revenueEntries.length > 0;
  const scheduleTotal = hasRevenueEntries
    ? revenueEntries.reduce((sum, entry) => sum + (entry.amount || 0), 0)
    : isEdit && !forecast?.revenueEntries?.length
      ? legacyTotal(forecast?.distributions)
      : 0;

  const handleFinish = (values: any) => {
    const projectionNum = Number(values.projection) || 0;
    if ((!isEdit || forecast?.revenueEntries?.length) && revenueEntries.length === 0) {
      message.error('Add at least one dated revenue entry');
      return;
    }
    // Name each incomplete entry (its milestone number, or its row) and what it is missing.
    const incompleteEntries = revenueEntries.flatMap((entry, index) => {
      const missing = [
        !entry.recognitionMonth && 'invoice submission month',
        !entry.realizationDate && 'realization month',
        (!entry.amount || entry.amount <= 0) && 'amount above 0',
      ].filter(Boolean);
      return missing.length
        ? [`${entry.milestoneId || `Row ${index + 1} (new)`}: ${missing.join(', ')}`]
        : [];
    });
    if (incompleteEntries.length > 0) {
      message.error(`Complete the revenue entries. ${incompleteEntries.join('; ')}`, 8);
      return;
    }
    if (hasRevenueEntries && scheduleTotal !== projectionNum) {
      message.error(
        `Revenue entry total (${currency} ${scheduleTotal.toLocaleString(undefined, AMOUNT_FORMAT)}) must equal the Projection Value (${currency} ${projectionNum.toLocaleString(undefined, AMOUNT_FORMAT)})`
      );
      return;
    }
    const payload: CreateForecastPayload = {
      entityId: values.entityId,
      customerId: values.customerId,
      plantId: values.plantId,
      title: values.title,
      description: values.description,
      forecastDate: values.forecastDate.format('YYYY-MM-DD'),
      status: values.status || 'forecast_projected',
      notes: values.notes,
      projection: projectionNum,
      // Sent on create, and on edit only when changed.
      ...(!isEdit || currency !== forecast?.currency ? { currency } : {}),
    };
    if (hasRevenueEntries) {
      payload.revenueEntries = revenueEntries.map((entry) => ({
        milestoneId: entry.milestoneId,
        recognitionDate: getRecognitionDate(entry.recognitionMonth)!,
        realizationDate: getRealizationDate(entry.realizationDate)!,
        amount: entry.amount!,
      }));
    }
    // Cancelling is confirmed first, since its amounts then drop out of the outlook.
    if (isEdit && values.status === 'forecast_cancelled' && forecast?.status !== 'forecast_cancelled') {
      Modal.confirm({
        title: `Cancel forecast ${forecast?.forecastId}?`,
        content: 'Its amounts, including those on its SoWs, are left out of Revenue Outlook and Cashflow, and its status no longer follows its milestones. Its SoWs, POs and invoices are not changed. You can reopen it later.',
        okText: 'Cancel forecast',
        okButtonProps: { danger: true },
        cancelText: 'Keep forecast',
        onOk: () => mutation.mutate(payload),
      });
      return;
    }
    mutation.mutate(payload);
  };

  const updateEntry = (index: number, field: 'recognitionMonth' | 'realizationDate' | 'amount', value: Dayjs | number | null) => {
    markDirty();
    setRevenueEntries((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], [field]: value };
      // Realization follows the recognition month plus the credit period, unless set by hand.
      if (field === 'recognitionMonth') {
        next[index].realizationDate = realizationAfterRecognitionChange(
          prev[index].recognitionMonth, value as Dayjs | null, prev[index].realizationDate, realizationRule, 'month',
        );
      }
      return next;
    });
  };

  const addRevenueEntry = () => {
    markDirty();
    setRevenueEntries((prev) => [
      ...prev,
      {
        milestoneId: undefined,
        recognitionMonth: null,
        realizationDate: null,
        amount: null,
      },
    ]);
  };

  const removeRevenueEntry = (index: number) => {
    markDirty();
    setRevenueEntries((prev) => prev.filter((_, i) => i !== index));
  };

  const refreshBreakdownData = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ['forecast-milestone-breakdown'] }),
      qc.invalidateQueries({ queryKey: ['forecasts'] }),
      qc.invalidateQueries({ queryKey: ['sows'] }),
      qc.invalidateQueries({ queryKey: ['pos'] }),
      qc.invalidateQueries({ queryKey: ['dashboard-summary'] }),
    ]);
  };

  const linkBreakdownMilestoneToSOW = async (row: ForecastMilestoneBreakdownItem) => {
    if (!forecast) return;
    const sowId = linkSOWByKey[row.key];
    if (!sowId) {
      message.error('Select a SoW first');
      return;
    }
    if (!row.recognitionDate || !row.realizationDate) {
      message.error('The forecast milestone is missing dates');
      return;
    }

    setSavingBreakdownKey(row.key);
    try {
      const sowResponse = await sowsApi.getById(sowId);
      const sow = sowResponse.data.data;
      if (!sow) throw new Error('SoW was not found');

      const alreadyLinked = sow.milestones.some(
        (milestone) => milestone.forecastMilestoneId === row.forecastMilestoneId
      );
      if (alreadyLinked) throw new Error('This forecast milestone is already linked to this SoW');

      const milestones = [
        ...sow.milestones.map((milestone) => ({
          _id: milestone._id,
          milestoneNo: milestone.milestoneNo,
          forecastMilestoneId: milestone.forecastMilestoneId,
          description: milestone.description,
          amount: milestone.amount,
          recognitionDate: milestone.recognitionDate?.slice(0, 10)
            || milestone.deliveryDate?.slice(0, 10)
            || getRecognitionDate(dayjs(row.recognitionDate))!,
          realizationDate: milestone.realizationDate?.slice(0, 10)
            || getRealizationDate(dayjs(row.realizationDate))!,
        })),
        {
          forecastMilestoneId: row.forecastMilestoneId,
          description: row.description || forecast.description,
          amount: row.amount,
          recognitionDate: row.recognitionDate.slice(0, 10),
          realizationDate: row.realizationDate.slice(0, 10),
        },
      ];

      await sowsApi.update(sow._id, {
        forecastId: forecast._id,
        milestones,
      });
      setLinkSOWByKey((current) => {
        const next = { ...current };
        delete next[row.key];
        return next;
      });
      message.success('Forecast milestone linked to SoW');
      await refreshBreakdownData();
    } catch (error: any) {
      const data = error?.response?.data;
      message.error(data?.message || data?.errors?.[0]?.msg || error?.message || 'Failed to link milestone');
    } finally {
      setSavingBreakdownKey(null);
    }
  };

  const beginBreakdownEdit = (row: ForecastMilestoneBreakdownItem) => {
    setEditingBreakdown({
      key: row.key,
      amount: row.amount,
      description: row.description,
      recognitionMonth: row.recognitionDate ? dayjs(row.recognitionDate) : null,
      realizationMonth: row.realizationDate ? dayjs(row.realizationDate) : null,
    });
  };

  const saveBreakdownEdit = async (row: ForecastMilestoneBreakdownItem) => {
    const draft = editingBreakdown;
    if (!draft || draft.key !== row.key || !forecast) return;
    if (!Number.isFinite(draft.amount) || draft.amount <= 0) {
      message.error('Amount must be greater than zero');
      return;
    }

    if (!draft.recognitionMonth || !draft.realizationMonth) {
      message.error('Select both recognition and realization months');
      return;
    }

    setSavingBreakdownKey(row.key);
    try {
      const items = breakdown?.items || [];
      if (row.stage === 'forecast_only') {
        const entries = revenueEntries;
        const linkedAmount = items
          .filter((item) => item.forecastMilestoneId === row.forecastMilestoneId && item.stage !== 'forecast_only')
          .reduce((sum, item) => sum + item.amount, 0);
        const newAmount = draft.amount + linkedAmount;
        const updatedEntries = entries.map((entry) => ({
          ...entry,
          amount: entry.milestoneId === row.forecastMilestoneId ? newAmount : entry.amount,
          recognitionMonth: entry.milestoneId === row.forecastMilestoneId ? draft.recognitionMonth : entry.recognitionMonth,
          realizationDate: entry.milestoneId === row.forecastMilestoneId ? draft.realizationMonth : entry.realizationDate,
        }));
        const payloadEntries = updatedEntries.map((entry) => ({
          milestoneId: entry.milestoneId,
          recognitionDate: getRecognitionDate(entry.recognitionMonth)!,
          realizationDate: getRealizationDate(entry.realizationDate)!,
          amount: entry.amount!,
        }));
        if (!entries.some((entry) => entry.milestoneId === row.forecastMilestoneId)) {
          throw new Error('Forecast milestone was not found');
        }
        await forecastsApi.update(forecast._id, {
          revenueEntries: payloadEntries,
          projection: updatedEntries.reduce((sum, entry) => sum + (entry.amount || 0), 0),
        });
        setRevenueEntries(inDateOrder(updatedEntries));
        form.setFieldValue('projection', updatedEntries.reduce((sum, entry) => sum + (entry.amount || 0), 0));
      } else if (row.sowId && row.sowMilestoneId) {
        const sowResponse = await sowsApi.getById(row.sowId);
        const milestone = sowResponse.data.data?.milestones.find((item) => item._id === row.sowMilestoneId);
        if (!milestone) throw new Error('SoW milestone was not found');
        // A milestone can span several rows (SoW, PO, Invoice). Changing one row's amount
        // moves the milestone total by the same difference; issued invoices never change.
        const invoicedOnPO = items
          .filter((item) =>
            item.stage === 'invoiced'
            && item.poId === row.poId
            && item.sowId === row.sowId
            && item.sowMilestoneId === row.sowMilestoneId
          )
          .reduce((sum, item) => sum + item.amount, 0);
        const amountChanged = row.stage !== 'invoiced' && draft.amount !== row.amount;
        const response = await sowsApi.updateMilestone(row.sowId, row.sowMilestoneId, {
          ...(row.stage === 'sow_only' ? { description: draft.description.trim() } : {}),
          recognitionDate: getRecognitionDate(draft.recognitionMonth)!,
          realizationDate: getRealizationDate(draft.realizationMonth)!,
          ...(amountChanged ? { amount: milestone.amount + draft.amount - row.amount } : {}),
          ...(amountChanged && row.stage === 'po_only' && row.poId
            ? { poAllocation: { poId: row.poId, amount: draft.amount + invoicedOnPO } }
            : {}),
        });
        if (response.data.message) message.warning(response.data.message, 8);

        // The server also updated this Forecast; reload it so saving the form keeps the change.
        const savedForecast = (await forecastsApi.getById(forecast._id)).data.data;
        if (!savedForecast) throw new Error('The updated forecast was not returned');
        setRevenueEntries(toRevenueEntryRows(savedForecast));
        form.setFieldsValue({ projection: savedForecast.projection });
      }

      setEditingBreakdown(null);
      message.success('Milestone updated');
      await refreshBreakdownData();
    } catch (error: any) {
      const data = error?.response?.data;
      message.error(data?.message || data?.errors?.[0]?.msg || error?.message || 'Failed to update milestone');
    } finally {
      setSavingBreakdownKey(null);
    }
  };

  const addBreakdownMilestone = async () => {
    if (!forecast) return;
    if (!forecast.revenueEntries?.length) {
      message.error('Legacy forecasts must be converted to dated milestones before adding another milestone');
      return;
    }
    if (
      !newMilestoneAmount || newMilestoneAmount <= 0
      || !newMilestoneRecognitionMonth
      || !newMilestoneRealizationMonth
    ) {
      message.error('Select both months and enter an amount greater than zero');
      return;
    }

    setSavingBreakdownKey('new-milestone');
    try {
      const updatedEntries = [
        ...revenueEntries,
        {
          recognitionMonth: newMilestoneRecognitionMonth,
          realizationDate: newMilestoneRealizationMonth,
          amount: newMilestoneAmount,
        },
      ];
      const projection = updatedEntries.reduce((sum, entry) => sum + (entry.amount || 0), 0);
      const response = await forecastsApi.update(forecast._id, {
        revenueEntries: updatedEntries.map((entry) => ({
          milestoneId: entry.milestoneId,
          recognitionDate: getRecognitionDate(entry.recognitionMonth)!,
          realizationDate: getRealizationDate(entry.realizationDate)!,
          amount: entry.amount!,
        })),
        projection,
        linkedSOWId: newMilestoneSOWId,
        linkedSOWMilestoneDescription: newMilestoneSOWDescription.trim() || forecast.description,
      });
      const savedForecast = response.data.data;
      if (!savedForecast) throw new Error('The saved forecast was not returned');

      setRevenueEntries(toRevenueEntryRows(savedForecast));
      form.setFieldValue('projection', savedForecast.projection ?? projection);
      setAddMilestoneOpen(false);
      setNewMilestoneAmount(null);
      setNewMilestoneRecognitionMonth(null);
      setNewMilestoneRealizationMonth(null);
      setNewMilestoneSOWId(undefined);
      setNewMilestoneSOWDescription('');
      message.success(newMilestoneSOWId ? 'Milestone added to Forecast and linked SoW' : 'Milestone added');
      await refreshBreakdownData();
    } catch (error: any) {
      const data = error?.response?.data;
      message.error(data?.message || data?.errors?.[0]?.msg || error?.message || 'Failed to add milestone');
    } finally {
      setSavingBreakdownKey(null);
    }
  };

  const deleteBreakdownRow = async (row: ForecastMilestoneBreakdownItem) => {
    if (!forecast || row.stage === 'invoiced') return;
    setSavingBreakdownKey(row.key);
    try {
      const items = breakdown?.items || [];
      if (row.stage === 'forecast_only') {
        const entries = revenueEntries;
        if (entries.length <= 1) throw new Error('A forecast must retain at least one milestone');
        const nextEntries = entries.filter((entry) => entry.milestoneId !== row.forecastMilestoneId);
        if (nextEntries.length === entries.length) throw new Error('Forecast milestone was not found');
        await forecastsApi.update(forecast._id, {
          revenueEntries: nextEntries.map((entry) => ({
            milestoneId: entry.milestoneId,
            recognitionDate: getRecognitionDate(entry.recognitionMonth)!,
            realizationDate: getRealizationDate(entry.realizationDate)!,
            amount: entry.amount!,
          })),
          projection: nextEntries.reduce((sum, entry) => sum + (entry.amount || 0), 0),
        });
        setRevenueEntries(nextEntries);
        form.setFieldValue('projection', nextEntries.reduce((sum, entry) => sum + (entry.amount || 0), 0));
      } else if (row.stage === 'sow_only' && row.sowId && row.sowMilestoneId) {
        const hasPOAllocation = items.some((item) =>
          item.sowId === row.sowId
          && item.sowMilestoneId === row.sowMilestoneId
          && (item.stage === 'po_only' || item.stage === 'invoiced')
        );
        if (hasPOAllocation) throw new Error('Remove its PO allocations before deleting this SoW milestone');
        const sowResponse = await sowsApi.getById(row.sowId);
        const sow = sowResponse.data.data;
        if (!sow) throw new Error('SoW was not found');
        if (sow.milestones.length <= 1) throw new Error('A SoW must retain at least one milestone');
        const milestones = sow.milestones
          .filter((milestone) => milestone._id !== row.sowMilestoneId)
          .map((milestone) => {
            if (!milestone.recognitionDate || !milestone.realizationDate) {
              throw new Error('A SoW milestone is missing a date; edit the SoW in its module first');
            }
            return {
              _id: milestone._id,
              forecastMilestoneId: milestone.forecastMilestoneId,
              description: milestone.description,
              amount: milestone.amount,
              recognitionDate: milestone.recognitionDate.slice(0, 10),
              realizationDate: milestone.realizationDate.slice(0, 10),
            };
          });
        if (milestones.length === sow.milestones.length) throw new Error('SoW milestone was not found');
        await sowsApi.update(sow._id, { milestones });
      } else if (row.stage === 'po_only' && row.poId && row.sowId && row.sowMilestoneId) {
        const hasInvoice = items.some((item) =>
          item.stage === 'invoiced'
          && item.poId === row.poId
          && item.sowMilestoneId === row.sowMilestoneId
        );
        if (hasInvoice) throw new Error('Remove the invoice allocation through the Invoice module first');
        const poResponse = await posApi.getById(row.poId);
        const po = poResponse.data.data;
        if (!po) throw new Error('PO was not found');
        let found = false;
        const allocations = po.allocations.map((allocation) => {
          const sowId = getId(allocation.sowId);
          if (sowId !== row.sowId) {
            return {
              sowId,
              amount: allocation.amount,
              milestoneAllocations: allocation.milestoneAllocations || [],
            };
          }
          const milestoneAllocations = (allocation.milestoneAllocations || []).filter((item) => {
            const matches = item.sowMilestoneId === row.sowMilestoneId;
            if (matches) found = true;
            return !matches;
          });
          if (milestoneAllocations.length === 0) {
            return { sowId, amount: allocation.amount };
          }
          return {
            sowId,
            amount: milestoneAllocations.reduce((sum, item) => sum + item.amount, 0),
            milestoneAllocations,
          };
        });
        if (!found) throw new Error('PO milestone allocation was not found');
        await posApi.update(po._id, { allocations });
      }

      setEditingBreakdown(null);
      message.success('Milestone deleted');
      await refreshBreakdownData();
    } catch (error: any) {
      const data = error?.response?.data;
      message.error(data?.message || data?.errors?.[0]?.msg || error?.message || 'Failed to delete milestone');
    } finally {
      setSavingBreakdownKey(null);
    }
  };

  const grandTotal = scheduleTotal;
  // Rows stay where the user put them while editing; they are put in date order
  // when the forecast is saved (and when it is opened).
  const orderedRevenueEntries = revenueEntries.map((row, index) => ({ row, index }));

  const entryColumns = [
    {
      title: 'Milestone No.',
      key: 'milestoneId',
      width: 180,
      render: (_: unknown, row: RevenueEntryRow) => row.milestoneId || 'Assigned on save',
    },
    {
      title: (
        <div>
          <div>Recognition</div>
          <div style={{ fontSize: FONT_SIZE.xs, color: COLORS.textSecondary }}>(Invoice submission month)</div>
        </div>
      ),
      key: 'recognitionMonth',
      width: 170,
      render: (_: unknown, row: RevenueEntryRow & { index: number }) => (
        <DatePicker
          picker="month"
          value={row.recognitionMonth}
          format="MMM YYYY"
          style={{ width: '100%' }}
          onChange={(value) => updateEntry(row.index, 'recognitionMonth', value)}
        />
      ),
    },
    {
      title: 'FY / Quarter',
      key: 'period',
      width: 120,
      render: (_: unknown, row: RevenueEntryRow) => {
        const period = getFYQuarter(row.recognitionMonth);
        return period ? `${period.fy} · ${period.quarter}` : '—';
      },
    },
    {
      title: (
        <div>
          <div>Realization</div>
          <div style={{ fontSize: FONT_SIZE.xs, color: COLORS.textSecondary }}>(Cash in Bank)</div>
        </div>
      ),
      key: 'realizationDate',
      width: 170,
      render: (_: unknown, row: RevenueEntryRow & { index: number }) => (
        <DatePicker
          picker="month"
          value={row.realizationDate}
          disabledDate={disableBeforeRecognition(row.recognitionMonth, 'month')}
          format="MMM YYYY"
          style={{ width: '100%' }}
          onChange={(value) => updateEntry(row.index, 'realizationDate', value)}
        />
      ),
    },
    {
      title: `Amount (${currency})`,
      key: 'amount',
      width: 140,
      render: (_: unknown, row: RevenueEntryRow & { index: number }) => (
        <InputNumber
          value={row.amount}
          min={0}
          precision={0}
          style={{ width: '100%' }}
          onChange={(value) => updateEntry(row.index, 'amount', value)}
        />
      ),
    },
    {
      title: '',
      key: 'delete',
      width: 40,
      render: (_: unknown, row: RevenueEntryRow & { index: number }) => (
        <Button size="small" danger icon={<DeleteOutlined />} onClick={() => removeRevenueEntry(row.index)} />
      ),
    },
  ];

  const breakdownStageLabels: Record<ForecastMilestoneStage, string> = {
    forecast_only: 'Forecast',
    sow_only: 'SoW',
    po_only: 'PO',
    invoiced: 'Invoice',
  };
  const getBreakdownStageLabel = (row: ForecastMilestoneBreakdownItem) => {
    const hasLinkedSOW = row.stage === 'forecast_only' && (breakdown?.items || []).some((item) =>
      item.forecastMilestoneId === row.forecastMilestoneId && !!item.sowId
    );
    return breakdownStageLabels[hasLinkedSOW ? 'sow_only' : row.stage];
  };
  const breakdownColumns = [
    {
      title: 'Stage',
      dataIndex: 'stage',
      key: 'stage',
      width: 180,
      render: (_: ForecastMilestoneStage, row: ForecastMilestoneBreakdownItem) => (
        <Tag>{getBreakdownStageLabel(row)}</Tag>
      ),
    },
    { title: 'SoW', dataIndex: 'sowNumber', key: 'sowNumber', width: 130, render: (value?: string) => value || '—' },
    { title: 'Payment Milestone', dataIndex: 'forecastMilestoneId', key: 'forecastMilestoneId', width: 170 },
    { title: 'PO', dataIndex: 'poNumber', key: 'poNumber', width: 130, render: (value?: string) => value || '—' },
    { title: 'Invoice', dataIndex: 'invoiceNumber', key: 'invoiceNumber', width: 140, render: (value?: string) => value || '—' },
    {
      title: 'Description',
      dataIndex: 'description',
      key: 'description',
      width: 220,
      render: (description: string, row: ForecastMilestoneBreakdownItem) =>
        editingBreakdown?.key === row.key && row.stage === 'sow_only' ? (
          <Input
            value={editingBreakdown.description}
            onChange={(event) => setEditingBreakdown({ ...editingBreakdown, description: event.target.value })}
            maxLength={200}
          />
        ) : description,
    },
    {
      title: 'Recognition',
      dataIndex: 'recognitionDate',
      key: 'recognitionDate',
      width: 170,
      render: (value: string | undefined, row: ForecastMilestoneBreakdownItem) =>
        editingBreakdown?.key === row.key ? (
          <DatePicker
            picker="month"
            value={editingBreakdown.recognitionMonth}
            format="MMM YYYY"
            onChange={(month) => setEditingBreakdown({
              ...editingBreakdown,
              recognitionMonth: month,
              realizationMonth: realizationAfterRecognitionChange(
                editingBreakdown.recognitionMonth, month, editingBreakdown.realizationMonth, realizationRule, 'month',
              ),
            })}
          />
        ) : value ? dayjs(value).format('MMM YYYY') : '—',
    },
    {
      title: 'Realization',
      dataIndex: 'realizationDate',
      key: 'realizationDate',
      width: 170,
      render: (value: string | undefined, row: ForecastMilestoneBreakdownItem) =>
        editingBreakdown?.key === row.key ? (
          <DatePicker
            picker="month"
            value={editingBreakdown.realizationMonth}
            disabledDate={disableBeforeRecognition(editingBreakdown.recognitionMonth, 'month')}
            format="MMM YYYY"
            onChange={(month) => setEditingBreakdown({ ...editingBreakdown, realizationMonth: month })}
          />
        ) : value ? dayjs(value).format('MMM YYYY') : '—',
    },
    {
      title: `Amount (${currency})`,
      dataIndex: 'amount',
      key: 'amount',
      width: 170,
      align: 'right' as const,
      render: (amount: number, row: ForecastMilestoneBreakdownItem) =>
        editingBreakdown?.key === row.key && row.stage !== 'invoiced' ? (
          <InputNumber
            value={editingBreakdown.amount}
            min={1}
            precision={0}
            style={{ width: '100%' }}
            onChange={(value) => setEditingBreakdown({ ...editingBreakdown, amount: value ?? 0 })}
          />
        ) : <Text strong>{amount.toLocaleString(undefined, AMOUNT_FORMAT)}</Text>,
    },
    {
      title: 'Actions',
      key: 'actions',
      width: 280,
      fixed: 'right' as const,
      render: (_: unknown, row: ForecastMilestoneBreakdownItem) => {
        const isEditingRow = editingBreakdown?.key === row.key;
        const isBusy = savingBreakdownKey === row.key;
        const hasLinkedSOW = row.stage === 'forecast_only' && (breakdown?.items || []).some((item) =>
          item.forecastMilestoneId === row.forecastMilestoneId && item.sowId
        );
        const hasLinkedPO = row.stage === 'sow_only' && (breakdown?.items || []).some((item) =>
          item.sowId === row.sowId
          && item.sowMilestoneId === row.sowMilestoneId
          && (item.stage === 'po_only' || item.stage === 'invoiced')
        );
        const hasLinkedInvoice = row.stage === 'po_only' && (breakdown?.items || []).some((item) =>
          item.stage === 'invoiced'
          && item.poId === row.poId
          && item.sowMilestoneId === row.sowMilestoneId
        );
        const deleteBlockedReason = row.stage === 'invoiced'
          ? 'Issued invoice rows are protected'
          : hasLinkedSOW
            ? 'Remove the linked SoW milestone first'
            : hasLinkedPO
              ? 'Remove linked PO allocations first'
              : hasLinkedInvoice
                ? 'Remove the invoice allocation through the Invoice module first'
                : undefined;

        if (isEditingRow) {
          return (
            <Space size={4}>
              <Button
                size="small"
                type="primary"
                loading={isBusy}
                onClick={() => void saveBreakdownEdit(row)}
              >
                Save
              </Button>
              <Button size="small" disabled={isBusy} onClick={() => setEditingBreakdown(null)}>
                Cancel
              </Button>
            </Space>
          );
        }
        if (row.stage === 'forecast_only') {
          return (
            <Space size={4}>
              <Select
                size="small"
                allowClear
                value={linkSOWByKey[row.key]}
                placeholder="Select SoW"
                style={{ width: 150 }}
                options={validSOWs.map((sow) => ({
                  value: sow._id,
                  label: `${sow.sowId} — ${sow.title}`,
                }))}
                onChange={(value) => setLinkSOWByKey((current) => ({
                  ...current,
                  [row.key]: value,
                }))}
              />
              <Button
                size="small"
                type="primary"
                disabled={!linkSOWByKey[row.key] || !!savingBreakdownKey}
                loading={isBusy}
                onClick={() => void linkBreakdownMilestoneToSOW(row)}
              >
                Link
              </Button>
              <Tooltip title="Edit">
                <Button
                  size="small"
                  icon={<EditOutlined />}
                  disabled={!!editingBreakdown || !!savingBreakdownKey}
                  onClick={() => beginBreakdownEdit(row)}
                />
              </Tooltip>
              <Tooltip title="Delete">
                <span>
                  <Popconfirm
                    title="Delete this milestone?"
                    description="The Forecast milestone row will be removed."
                    onConfirm={() => void deleteBreakdownRow(row)}
                    okText="Delete"
                    okButtonProps={{ danger: true, loading: isBusy }}
                  >
                    <Button
                      size="small"
                      danger
                      icon={<DeleteOutlined />}
                      disabled={!!editingBreakdown || !!savingBreakdownKey}
                    />
                  </Popconfirm>
                </span>
              </Tooltip>
            </Space>
          );
        }
        return (
          <Space size={4}>
            <Tooltip title={row.stage === 'invoiced' ? 'Edit dates' : 'Edit'}>
              <Button
                size="small"
                icon={<EditOutlined />}
                disabled={!!editingBreakdown || !!savingBreakdownKey}
                onClick={() => beginBreakdownEdit(row)}
              />
            </Tooltip>
            <Tooltip title={deleteBlockedReason}>
              <span>
                <Popconfirm
                  title="Delete this milestone row?"
                  description="Only this milestone or allocation will be removed; the source document is retained."
                  onConfirm={() => void deleteBreakdownRow(row)}
                  okText="Delete"
                  okButtonProps={{ danger: true, loading: isBusy }}
                  disabled={!!deleteBlockedReason || !!editingBreakdown || !!savingBreakdownKey}
                >
                  <Button
                    size="small"
                    danger
                    icon={<DeleteOutlined />}
                    loading={isBusy}
                    disabled={!!deleteBlockedReason || !!editingBreakdown || !!savingBreakdownKey}
                  />
                </Popconfirm>
              </span>
            </Tooltip>
          </Space>
        );
      },
    },
  ];

  const watchedProjection = Form.useWatch('projection', form);
  const projectionValue = Number(watchedProjection) || 0;
  const remainingValue = projectionValue - grandTotal;
  const remainingColor = remainingValue === 0 ? COLORS.success : COLORS.error;

  return (
    <Drawer
      title={isEdit ? `Edit Forecast: ${forecast?.forecastId}` : 'New Forecast'}
      open={open}
      onClose={() => confirmClose(onClose, !!editingBreakdown)}
      maskClosable={false}
      width={isMobile ? '100%' : isEdit ? '92vw' : 680}
      destroyOnHidden
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>
            Allocated: <strong>{currency} {grandTotal.toLocaleString(undefined, AMOUNT_FORMAT)}</strong>
            {' / '}Projection: <strong>{currency} {projectionValue.toLocaleString(undefined, AMOUNT_FORMAT)}</strong>
          </Text>
          <Space>
            <Button onClick={() => confirmClose(onClose, !!editingBreakdown)}>Cancel</Button>
            <Button type="primary" loading={mutation.isPending} onClick={() => form.submit()}>
              {isEdit ? 'Save Changes' : 'Create Forecast'}
            </Button>
          </Space>
        </div>
      }
    >
      <Form form={form} layout="vertical" onFinish={handleFinish} onValuesChange={markDirty} requiredMark="optional">

        <SectionLabel>Entity, Customer & Site</SectionLabel>
        {/* Side by side on wide screens to keep this section short. */}
        <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr 1fr', columnGap: 12 }}>
          <Form.Item
            name="entityId"
            label="Business Entity"
            rules={[{ required: true, message: 'Select the entity raising this forecast' }]}
          >
            <Select
              placeholder={entities.length === 0 ? 'No entities configured — add one in Administration' : 'Select entity'}
              disabled={entities.length === 0}
              options={entities.map((e) => ({
                value: e._id,
                label: (
                  <span>
                    {e.name}
                    <span style={{ color: COLORS.textSecondary, fontSize: FONT_SIZE.xs, marginLeft: 6 }}>({e.entityCode})</span>
                  </span>
                ),
              }))}
            />
          </Form.Item>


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
                form.setFieldValue('plantId', undefined);
              }}
            />
          </Form.Item>

          <Form.Item name="plantId" label="Site" rules={[{ required: true, message: 'Select a site' }]}>
            <Select
              showSearch
              placeholder="Select site"
              disabled={isEdit || !selectedCustomerId}
              options={plants.map((p) => ({ value: p._id, label: `${p.plantName} (${p.plantCode})` }))}
              filterOption={(input, option) =>
                String(option?.label).toLowerCase().includes(input.toLowerCase())
              }
              onChange={(id) => setSelectedPlantId(id)}
            />
          </Form.Item>
        </div>

        {selectedPlantId && (
          <CurrencyField
            currency={currency}
            editable={!currencyLocked}
            onChange={(value) => { markDirty(); setCurrencyOverride(value); }}
            lockedReason={currencyLocked ? 'A SoW of this forecast is on a PO, so its currency can no longer be changed.' : undefined}
            note={
              isEdit && currency !== forecast?.currency
                ? `Changes from ${forecast?.currency}${forecast?.linkedSOWIds?.length ? '; its SoWs change too' : ''}. Amounts are not converted.`
                : currency === defaultCurrency
                  ? (sitePlantCurrency ? 'Site default' : 'Customer default')
                  : `Default is ${defaultCurrency}`
            }
          />
        )}

        {/* ── Forecast Details ─────────────────────────────────────────── */}
        <SectionLabel>Forecast Details</SectionLabel>

        <Form.Item
          name="title"
          label="Forecast Title"
          rules={[{ required: true, whitespace: true, message: 'Forecast Title is required' }]}
        >
          <Input placeholder="e.g. SFS Phase 2 Implementation & Support" maxLength={200} />
        </Form.Item>

        <Form.Item
          name="description"
          label="Description"
          rules={[{ required: true, message: 'Description is required' }]}
        >
          <Input placeholder="e.g. Annual SFS deployment and services engagement" maxLength={200} />
        </Form.Item>

        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          <Form.Item
            name="forecastDate"
            label="Forecast Date"
            rules={[{ required: true, message: 'Select the Forecast Date' }]}
            style={{ width: 150 }}
          >
            <DatePicker format="DD MMM YYYY" style={{ width: '100%' }} />
          </Form.Item>

          <Form.Item
            name="status"
            label="Status"
            style={{ width: 230 }}
            initialValue="forecast_projected"
            tooltip="Set from the milestones: Projected while all are at Forecast or SoW, Signed once all are on a PO or invoice, FC Projected / Signed in between. Only Cancelled is chosen by hand."
          >
            <Select
              options={[
                { value: automaticStatus, label: `${FORECAST_STATUS_LABELS[automaticStatus]} (automatic)`, title: FORECAST_STATUS_FULL_FORMS[automaticStatus] },
                { value: 'forecast_cancelled', label: FORECAST_STATUS_LABELS.forecast_cancelled },
              ]}
            />
          </Form.Item>

          <Form.Item
            name="projection"
            label="Projection Value"
            rules={[{ required: true, message: 'Projection Value is required' }]}
            tooltip={`Total projected revenue for this forecast in ${currency}`}
            style={{ width: 200 }}
          >
            <InputNumber min={0} precision={0} style={{ width: '100%' }} addonBefore={currency} />
          </Form.Item>
        </div>

        {!isEdit && (
          <>
            {/* ── Revenue Schedule ─────────────────────────────────────────── */}
            <SectionLabel>Revenue Schedule</SectionLabel>
            <Text type="secondary" style={{ fontSize: FONT_SIZE.sm, display: 'block', marginBottom: 12 }}>
              Add each revenue amount with its invoice submission month and expected realization month (Cash in Bank). All amounts in <Tag>{currency}</Tag>
            </Text>

            <Text type="secondary" style={{ fontSize: FONT_SIZE.sm, display: 'block', marginBottom: 12 }}>
              Scheduled: {currency} {grandTotal.toLocaleString(undefined, AMOUNT_FORMAT)} / {currency} {projectionValue.toLocaleString(undefined, AMOUNT_FORMAT)} — Remaining:{' '}
              <span style={{ color: remainingColor }}>
                {currency} {remainingValue.toLocaleString(undefined, AMOUNT_FORMAT)}
              </span>
            </Text>

            {isMobile ? (
              <>
                {orderedRevenueEntries.map(({ row, index }) => (
                  <RevenueEntryCard
                    key={index}
                    row={row}
                    index={index}
                    currency={currency}
                    updateEntry={updateEntry}
                    removeEntry={removeRevenueEntry}
                  />
                ))}
              </>
            ) : (
              <Table
                dataSource={orderedRevenueEntries.map(({ row, index }) => ({ ...row, index, key: index }))}
                columns={entryColumns}
                pagination={false}
                size="small"
                scroll={{ x: 940 }}
                style={{ marginBottom: 8 }}
              />
            )}

            <Button
              type="dashed"
              icon={<PlusOutlined />}
              onClick={addRevenueEntry}
              size="small"
              style={{ marginBottom: 16, width: isMobile ? '100%' : 'auto' }}
            >
              Add Forecast Milestone
            </Button>
          </>
        )}

        {isEdit && (
          <>
            <SectionLabel>Forecast / SoW / PO / Invoice Milestone Breakdown</SectionLabel>
            <Text type="secondary" style={{ display: 'block', marginBottom: 10, fontSize: FONT_SIZE.sm }}>
              Edit Forecast, SoW, and PO rows here. Only the dates can change on issued invoice rows; each amount appears once at its furthest linked stage.
            </Text>
            {!forecast?.revenueEntries?.length && (
              <Alert
                type="info"
                showIcon
                style={{ marginBottom: 12 }}
                message="This forecast uses a legacy FY/quarter schedule"
                description="It has no dated milestone rows to edit or append in this table."
              />
            )}
            <Table
              dataSource={breakdown?.items || []}
              columns={breakdownColumns}
              rowKey="key"
              loading={isBreakdownLoading}
              pagination={false}
              size="small"
              scroll={{ x: 1800 }}
              locale={{ emptyText: 'No milestone rows are available.' }}
            />
            <Button
              type="dashed"
              icon={<PlusOutlined />}
              disabled={!forecast?.revenueEntries?.length || !!editingBreakdown || !!savingBreakdownKey}
              onClick={() => setAddMilestoneOpen(true)}
              style={{ marginTop: 12 }}
            >
              Add Milestone
            </Button>
            <Modal
              title="Add Forecast Milestone"
              open={addMilestoneOpen}
              onCancel={() => setAddMilestoneOpen(false)}
              onOk={() => void addBreakdownMilestone()}
              confirmLoading={savingBreakdownKey === 'new-milestone'}
              okText="Add Milestone"
            >
              <Text type="secondary" style={{ display: 'block', marginBottom: 16 }}>
                Enter the recognition and realization months and amount. The new milestone will be added to the forecast.
              </Text>
              <div style={{ marginBottom: 12 }}>
                <Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>Recognition month</Text>
                <DatePicker
                  picker="month"
                  value={newMilestoneRecognitionMonth}
                  format="MMM YYYY"
                  style={{ width: '100%' }}
                  onChange={(month) => {
                    setNewMilestoneRealizationMonth(realizationAfterRecognitionChange(
                      newMilestoneRecognitionMonth, month, newMilestoneRealizationMonth, realizationRule, 'month',
                    ));
                    setNewMilestoneRecognitionMonth(month);
                  }}
                />
              </div>
              <div style={{ marginBottom: 12 }}>
                <Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>Realization month</Text>
                <DatePicker
                  picker="month"
                  value={newMilestoneRealizationMonth}
                  disabledDate={disableBeforeRecognition(newMilestoneRecognitionMonth, 'month')}
                  format="MMM YYYY"
                  style={{ width: '100%' }}
                  onChange={setNewMilestoneRealizationMonth}
                />
              </div>
              <div>
                <Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>Amount ({currency})</Text>
                <InputNumber
                  value={newMilestoneAmount}
                  min={1}
                  precision={0}
                  style={{ width: '100%' }}
                  onChange={setNewMilestoneAmount}
                />
              </div>
              <div style={{ marginTop: 12 }}>
                <Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>Link to SoW (optional)</Text>
                <Select
                  allowClear
                  value={newMilestoneSOWId}
                  placeholder="Select a linked SoW"
                  style={{ width: '100%' }}
                  options={validSOWs.map((sow) => ({
                    value: sow._id,
                    label: `${sow.sowId} — ${sow.title}`,
                  }))}
                  onChange={(value) => setNewMilestoneSOWId(value)}
                />
              </div>
              {newMilestoneSOWId && (
                <div style={{ marginTop: 12 }}>
                  <Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>SoW milestone description</Text>
                  <Input
                    value={newMilestoneSOWDescription}
                    placeholder={forecast?.description}
                    onChange={(event) => setNewMilestoneSOWDescription(event.target.value)}
                  />
                </div>
              )}
            </Modal>
            {!!breakdown?.unallocated.length && (
              <Alert
                type="warning"
                showIcon
                style={{ marginTop: 12 }}
                message="Some linked values need milestone allocation"
                description={
                  <ul style={{ margin: '4px 0 0', paddingLeft: 20 }}>
                    {breakdown.unallocated.map((entry) => (
                      <li key={entry.key}>
                        {entry.reference}{entry.amount > 0 ? ` (${currency} ${entry.amount.toLocaleString(undefined, AMOUNT_FORMAT)})` : ''}: {entry.reason}
                      </li>
                    ))}
                  </ul>
                }
              />
            )}
          </>
        )}

        {/* ── Notes ─────────────────────────────────────────────────────── */}
        <Divider style={{ margin: '16px 0 12px' }} />
        <Form.Item name="notes" label="Notes">
          <Input.TextArea
            rows={2}
            placeholder="Any additional context for this forecast…"
            maxLength={500}
            showCount
          />
        </Form.Item>
      </Form>
      {forecast && <StatusActivityHistory entityType="forecast" entityId={forecast._id} />}
    </Drawer>
  );
}

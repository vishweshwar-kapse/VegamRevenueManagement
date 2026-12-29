import { useState, useEffect, useRef } from 'react';
import {
  Drawer, Form, Input, Select, Button, Typography, Divider, Tag,
  InputNumber, Table, Space, message, Alert, Grid, Upload, DatePicker, Popconfirm, Tooltip, Radio, Modal,
} from 'antd';
import {
  PlusOutlined, DeleteOutlined, UploadOutlined, EditOutlined,
} from '@ant-design/icons';
import type { UploadFile } from 'antd';
import { useUnsavedChanges } from '@/hooks/useUnsavedChanges';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs, { Dayjs } from 'dayjs';
import { sowsApi, CreateSOWPayload } from '@/api/sows';
import { forecastsApi } from '@/api/forecasts';
import { posApi } from '@/api/pos';
import {
  SOW, Entity, Customer, CustomerPlant, Forecast, Currency,
  ForecastMilestoneBreakdown, ForecastMilestoneBreakdownItem, ForecastMilestoneStage,
} from '@/types';
import { useFormSelectors } from '@/hooks/useFormSelectors';
import { realizationAfterRecognitionChange, disableBeforeRecognition } from '@/utils/creditPeriod';
import SectionLabel from '@/components/Form/SectionLabel';
import StatusActivityHistory from '@/components/Activity/StatusActivityHistory';
import { COLORS, FONT_SIZE, SOW_STATUS_OPTIONS } from '@/constants/theme';
import { currentSowStatus } from '@/utils/sowStatus';
import { AMOUNT_FORMAT } from '@/utils/format';

const { Text } = Typography;
const { useBreakpoint } = Grid;

interface Props {
  open: boolean;
  sow: SOW | null;
  onClose: () => void;
  onSuccess: () => void;
}

interface MilestoneRow {
  _id?: string;
  milestoneNo?: string;
  forecastMilestoneId?: string;
  description: string;
  amount: number | null;
  recognitionMonth: Dayjs | null;
  realizationDate: Dayjs | null;
}

interface BreakdownDraft {
  key: string;
  amount: number;
  description: string;
  recognitionMonth: Dayjs | null;
  realizationMonth: Dayjs | null;
}

interface ForecastWithAvailableMilestones {
  forecast: Forecast;
  milestoneIds: string[];
  otherSOWCount: number; // SoWs linked to the forecast besides this one
}

const CURRENCY_OPTIONS = ['USD', 'INR', 'EUR', 'GBP', 'SGD', 'AED'].map((value) => ({ value, label: value }));

const EMPTY_MILESTONE: MilestoneRow = { description: '', amount: null, recognitionMonth: null, realizationDate: null };

/** Rows safe to replace: untouched blanks, and unsaved rows filled in from a Forecast. */
const isReplaceable = (row: MilestoneRow): boolean =>
  !row._id && (
    !!row.forecastMilestoneId
    || (!row.description.trim() && !row.amount && !row.recognitionMonth && !row.realizationDate)
  );

const toMilestoneRows = (sow: SOW): MilestoneRow[] =>
  sow.milestones?.length
    ? sow.milestones.map((m) => ({
        _id: m._id,
        milestoneNo: m.milestoneNo,
        forecastMilestoneId: m.forecastMilestoneId,
        description: m.description,
        amount: m.amount,
        recognitionMonth: m.recognitionDate
          ? dayjs(m.recognitionDate)
          : m.deliveryDate ? dayjs(m.deliveryDate) : null,
        realizationDate: m.realizationDate ? dayjs(m.realizationDate) : null,
      }))
      // Date order, as saved; rows are not reordered while being edited.
      .sort((a, b) =>
        (a.recognitionMonth?.valueOf() ?? Number.MAX_SAFE_INTEGER) - (b.recognitionMonth?.valueOf() ?? Number.MAX_SAFE_INTEGER)
        || (a.realizationDate?.valueOf() ?? Number.MAX_SAFE_INTEGER) - (b.realizationDate?.valueOf() ?? Number.MAX_SAFE_INTEGER))
    : [EMPTY_MILESTONE];

function getId(value: string | { _id: string } | undefined): string {
  if (!value) return '';
  return typeof value === 'string' ? value : value._id;
}

function getRecognitionDate(month: Dayjs | null): string | null {
  if (!month) return null;
  const lastDay = month.endOf('month');
  const daysSinceFriday = (lastDay.day() + 2) % 7;
  return lastDay.subtract(daysSinceFriday, 'day').format('YYYY-MM-DD');
}

function getFYQuarter(month: Dayjs | null): { fy: string; quarter: string } | null {
  if (!month) return null;
  const monthNumber = month.month() + 1;
  const fyStart = monthNumber >= 4 ? month.year() : month.year() - 1;
  const quarter = Math.floor(((monthNumber + 8) % 12) / 3) + 1;
  return {
    fy: `FY${String(fyStart).slice(-2)}-${String(fyStart + 1).slice(-2)}`,
    quarter: `Q${quarter}`,
  };
}

// ── Mobile card for a single milestone row ────────────────────────────────────

interface MilestoneCardProps {
  row: MilestoneRow;
  index: number;
  currency: string;
  update: (i: number, field: keyof MilestoneRow, value: string | number | Dayjs | null | undefined) => void;
  selectForecastMilestone: (i: number, milestoneId: string | undefined) => void;
  remove: (i: number) => void;
  forecastMilestones: { milestoneId: string; recognitionDate: string; realizationDate: string; amount: number }[];
  mappedIds: string[];
}

function MilestoneCard({
  row,
  index,
  currency,
  update,
  selectForecastMilestone,
  remove,
  forecastMilestones,
  mappedIds,
}: MilestoneCardProps) {
  const period = getFYQuarter(row.recognitionMonth);
  return (
    <div style={{
      background: COLORS.bgSubtle,
      border: `1px solid ${COLORS.borderLight}`,
      borderRadius: 8,
      padding: '10px 12px',
      marginBottom: 10,
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
        <Text strong style={{ fontSize: FONT_SIZE.sm }}>{row.forecastMilestoneId || 'Not linked'}</Text>
        <Button size="small" danger icon={<DeleteOutlined />} onClick={() => remove(index)} />
      </div>
      <Input
        placeholder="Description"
        value={row.description}
        onChange={(e) => update(index, 'description', e.target.value)}
        style={{ marginBottom: 8 }}
      />
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <div>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, display: 'block', marginBottom: 3 }}>
            Amount ({currency})
          </Text>
          <InputNumber
            value={row.amount}
            min={0}
            precision={0}
            style={{ width: '100%' }}
            onChange={(v) => update(index, 'amount', v ?? 0)}
          />
        </div>
        <div>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, display: 'block', marginBottom: 3 }}>
            <Text>Recognition</Text>
            <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, display: 'block' }}>(Submission Month)</Text>
          </Text>
          <DatePicker
            picker="month"
            format="MMM YYYY"
            value={row.recognitionMonth}
            style={{ width: '100%' }}
            onChange={(date) => update(index, 'recognitionMonth', date)}
          />
        </div>
      </div>
      <Text type="secondary" style={{ display: 'block', marginTop: 6, fontSize: FONT_SIZE.xs }}>
        {period ? `${period.fy} · ${period.quarter}` : 'Select recognition month to set FY'}
      </Text>
      <div style={{ marginTop: 8 }}>
        <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, display: 'block', marginBottom: 3 }}>
          <Text>Realization</Text>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, display: 'block' }}>(Cash in Bank)</Text>
        </Text>
        <DatePicker
          value={row.realizationDate}
          disabledDate={disableBeforeRecognition(row.recognitionMonth, 'day')}
          format="DD MMM YYYY"
          style={{ width: '100%' }}
          onChange={(date) => update(index, 'realizationDate', date)}
        />
      </div>
      {forecastMilestones.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, display: 'block', marginBottom: 3 }}>Forecast Milestone</Text>
          <Select
            allowClear
            value={row.forecastMilestoneId}
            placeholder="Map to a forecast milestone"
            style={{ width: '100%' }}
            options={forecastMilestones.map((entry) => ({
              value: entry.milestoneId,
              disabled: mappedIds.includes(entry.milestoneId) && row.forecastMilestoneId !== entry.milestoneId,
              label: `${entry.milestoneId} · ${dayjs(entry.recognitionDate).format('MMM YYYY')} · ${currency} ${entry.amount.toLocaleString(undefined, AMOUNT_FORMAT)}`,
            }))}
            onChange={(value) => selectForecastMilestone(index, value)}
          />
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────

export default function SOWFormDrawer({ open, sow, onClose, onSuccess }: Props) {
  const qc = useQueryClient();
  const screens = useBreakpoint();
  const isMobile = !screens.md;
  const isEdit = !!sow;

  const [form] = Form.useForm();
  const [milestones, setMilestones] = useState<MilestoneRow[]>([EMPTY_MILESTONE]);
  // Last saved rows, restored when the user switches back to the saved Forecast.
  const [savedMilestones, setSavedMilestones] = useState<MilestoneRow[]>([]);
  const [uploadFile, setUploadFile] = useState<UploadFile | null>(null);
  const { markDirty, confirmClose } = useUnsavedChanges(open, sow?._id);
  const [autoCreate, setAutoCreate] = useState(false);
  const [editingBreakdown, setEditingBreakdown] = useState<BreakdownDraft | null>(null);
  const [savingBreakdownKey, setSavingBreakdownKey] = useState<string | null>(null);
  const [addLinkedMilestoneOpen, setAddLinkedMilestoneOpen] = useState(false);
  const [linkedMilestoneDescription, setLinkedMilestoneDescription] = useState('');
  const [linkedMilestoneAmount, setLinkedMilestoneAmount] = useState<number | null>(null);
  const [linkedMilestoneRecognitionMonth, setLinkedMilestoneRecognitionMonth] = useState<Dayjs | null>(null);
  const [linkedMilestoneRealizationMonth, setLinkedMilestoneRealizationMonth] = useState<Dayjs | null>(null);

  const {
    entities, defaultEntity,
    customers, plants,
    selectedCustomerId, setSelectedCustomerId,
    selectedPlantId, setSelectedPlantId,
    currency: siteCurrency, setCurrency,
    realizationRule,
    resetSelectors,
  } = useFormSelectors({ open });
  // A new SoW may override the site's currency; a saved SoW keeps the one it was created in.
  const [currencyOverride, setCurrencyOverride] = useState<Currency | undefined>(undefined);
  useEffect(() => { setCurrencyOverride(undefined); }, [open, selectedPlantId]);
  const currency: Currency = isEdit
    ? ((sow?.currency as Currency | undefined) || siteCurrency)
    : (currencyOverride || siteCurrency);

  // Only offer same-customer/site forecasts that have at least one unused milestone.
  const {
    data: forecastOptions = [],
    isLoading: isForecastOptionsLoading,
    isError: isForecastOptionsError,
  } = useQuery({
    queryKey: ['forecasts', 'for-sow', selectedCustomerId, selectedPlantId, getId(sow?.forecastId)],
    queryFn: async (): Promise<ForecastWithAvailableMilestones[]> => {
      const firstResponse = await forecastsApi.list({
        customerId: selectedCustomerId,
        plantId: selectedPlantId,
        page: 1,
        limit: 200,
      });
      const firstPayload = firstResponse.data as any;
      const forecasts = (firstPayload.data || []) as Forecast[];
      const totalPages = Math.ceil((firstPayload.pagination?.total || forecasts.length) / 200);
      const remainingPages = await Promise.all(
        Array.from({ length: Math.max(totalPages - 1, 0) }, (_, index) =>
          forecastsApi.list({
            customerId: selectedCustomerId,
            plantId: selectedPlantId,
            page: index + 2,
            limit: 200,
          })
        )
      );
      const allForecasts = [
        ...forecasts,
        ...remainingPages.flatMap((response) => ((response.data as any).data || []) as Forecast[]),
      ];
      const sowFirstResponse = await sowsApi.list({
        customerId: selectedCustomerId,
        plantId: selectedPlantId,
        page: 1,
        limit: 200,
      });
      const sowFirstPayload = sowFirstResponse.data as any;
      const sows = (sowFirstPayload.data || []) as SOW[];
      const sowTotalPages = Math.ceil((sowFirstPayload.pagination?.total || sows.length) / 200);
      const remainingSOWPages = await Promise.all(
        Array.from({ length: Math.max(sowTotalPages - 1, 0) }, (_, index) =>
          sowsApi.list({
            customerId: selectedCustomerId,
            plantId: selectedPlantId,
            page: index + 2,
            limit: 200,
          })
        )
      );
      const allSOWs = [
        ...sows,
        ...remainingSOWPages.flatMap((response) => ((response.data as any).data || []) as SOW[]),
      ];

      const currentForecastId = getId(sow?.forecastId);
      const options = allForecasts.map((forecast) => {
        const linkedSOWIds = new Set((forecast.linkedSOWIds || []).map(String));
        const mappedMilestoneIds = new Set(
          allSOWs
            .filter((candidateSOW) =>
              getId(candidateSOW.forecastId) === forecast._id || linkedSOWIds.has(candidateSOW._id)
            )
            .flatMap((candidateSOW) =>
              candidateSOW.milestones
                .map((milestone) => milestone.forecastMilestoneId)
                .filter((id): id is string => !!id)
            )
        );
        const milestoneIds = (forecast.revenueEntries || [])
          .map((entry) => entry.milestoneId)
          .filter((id): id is string => !!id && !mappedMilestoneIds.has(id));
        const otherSOWCount = allSOWs.filter((candidateSOW) =>
          candidateSOW._id !== sow?._id
          && (getId(candidateSOW.forecastId) === forecast._id || linkedSOWIds.has(candidateSOW._id))
        ).length;
        return { forecast, milestoneIds, otherSOWCount };
      });
      return options.filter((option) =>
        option.milestoneIds.length > 0 || (isEdit && option.forecast._id === currentForecastId)
      );
    },
    enabled: open && !!selectedCustomerId && !!selectedPlantId,
  });
  // One currency per forecast: one in another currency can be linked only if no other SoW uses it
  // (it then takes on this SoW's currency).
  const availableForecasts = forecastOptions
    .filter((option) => option.forecast.currency === currency || option.otherSOWCount === 0)
    .map((option) => option.forecast);
  const hiddenForCurrency = forecastOptions.filter((option) =>
    option.forecast.currency !== currency && option.otherSOWCount > 0).length;

  const watchedForecastId = Form.useWatch('forecastId', form);
  const persistedForecastId = getId(sow?.forecastId);
  // Forecasts seen while the drawer is open, so a forecast linked before a customer or
  // site change stays linked and shown (with a warning) instead of being dropped.
  const seenForecastsRef = useRef(new Map<string, Forecast>());
  if (!open) seenForecastsRef.current = new Map();
  forecastOptions.forEach((option) => seenForecastsRef.current.set(option.forecast._id, option.forecast));
  const seenForecast = watchedForecastId ? seenForecastsRef.current.get(watchedForecastId) : undefined;
  // Only a forecast of another customer or site is kept this way.
  const mismatchedForecast = seenForecast
    && !availableForecasts.some((f) => f._id === seenForecast._id)
    && (getId(seenForecast.customerId as any) !== selectedCustomerId
      || getId(seenForecast.plantId as any) !== selectedPlantId)
    ? seenForecast
    : null;
  const selectedForecast = availableForecasts.find((f) => f._id === watchedForecastId)
    || (isEdit && watchedForecastId === persistedForecastId
      ? availableForecasts.find((forecast) => forecast._id === persistedForecastId)
      : undefined)
    || mismatchedForecast
    || null;
  const {
    data: breakdownResponse,
    isLoading: isBreakdownLoading,
    isError: isBreakdownError,
  } = useQuery({
    queryKey: ['forecast-milestone-breakdown', selectedForecast?._id],
    queryFn: () => forecastsApi.milestoneBreakdown(selectedForecast!._id),
    enabled: open && isEdit && !!sow?._id && !!selectedForecast?._id,
  });
  const breakdown = (breakdownResponse?.data as any)?.data as ForecastMilestoneBreakdown | undefined;
  const availableMilestoneIds = forecastOptions.find(
    (option) => option.forecast._id === selectedForecast?._id
  )?.milestoneIds || [];
  const mappedToCurrentSOW = new Set(
    milestones
      .map((milestone) => milestone.forecastMilestoneId)
      .filter((id): id is string => !!id)
  );
  const forecastMilestones = (selectedForecast?.revenueEntries || [])
    .filter((entry): entry is typeof entry & { milestoneId: string } =>
      !!entry.milestoneId
      && (availableMilestoneIds.includes(entry.milestoneId) || mappedToCurrentSOW.has(entry.milestoneId))
    );
  const mappedForecastMilestoneIds = Array.from(new Set([
    ...milestones
      .map((milestone) => milestone.forecastMilestoneId)
      .filter((id): id is string => !!id),
    ...(breakdown?.items || [])
      .filter((item) => !!item.sowId && item.sowId !== sow?._id)
      .map((item) => item.forecastMilestoneId),
  ]));
  const canShowLinkedBreakdown = !!(
    isEdit
    && sow?._id
    && selectedForecast
    && persistedForecastId === selectedForecast._id
  );
  const breakdownItems = breakdown?.items || [];
  const unassignedForecastBalance = breakdownItems
    .filter((item) => !item.sowId)
    .reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const sowBreakdownRows = breakdownItems.filter((item) => item.sowId === sow?._id);

  // ── Effects ───────────────────────────────────────────────────────────────────

  useEffect(() => {
    if (open && !isEdit && defaultEntity && !form.getFieldValue('entityId')) {
      form.setFieldsValue({ entityId: defaultEntity._id });
    }
  }, [open, isEdit, defaultEntity, form]);

  useEffect(() => {
    if (open && sow) {
      const cId = typeof sow.customerId === 'string' ? sow.customerId : (sow.customerId as Customer)._id;
      const pId = sow.plantId
        ? (typeof sow.plantId === 'string' ? sow.plantId : (sow.plantId as CustomerPlant)._id)
        : '';
      const eId = sow.entityId
        ? (typeof sow.entityId === 'string' ? sow.entityId : (sow.entityId as Entity)._id)
        : undefined;
      const fId = sow.forecastId
        ? (typeof sow.forecastId === 'string' ? sow.forecastId : (sow.forecastId as Forecast)._id)
        : undefined;

      setSelectedCustomerId(cId);
      setSelectedPlantId(pId);
      if (sow.currency) setCurrency(sow.currency);
      setMilestones(toMilestoneRows(sow));
      setSavedMilestones(toMilestoneRows(sow));
      setAutoCreate(false);
      setAddLinkedMilestoneOpen(false);
      setLinkedMilestoneDescription('');
      setLinkedMilestoneAmount(null);
      setLinkedMilestoneRecognitionMonth(null);
      setLinkedMilestoneRealizationMonth(null);
      setUploadFile(null);
      form.setFieldsValue({
        entityId: eId,
        customerId: cId,
        plantId: pId || undefined,
        title: sow.title,
        description: sow.description,
        sowDate: sow.sowDate ? dayjs(sow.sowDate) : null,
        status: currentSowStatus(sow),
        forecastId: fId,
        notes: sow.notes,
      });
    } else if (open && !sow) {
      form.resetFields();
      resetSelectors();
      setMilestones([EMPTY_MILESTONE]);
      setSavedMilestones([]);
      setAutoCreate(false);
      setAddLinkedMilestoneOpen(false);
      setLinkedMilestoneDescription('');
      setLinkedMilestoneAmount(null);
      setLinkedMilestoneRecognitionMonth(null);
      setLinkedMilestoneRealizationMonth(null);
      setUploadFile(null);
    }
  }, [open, sow, form]);

  // ── Milestone helpers ─────────────────────────────────────────────────────────

  const updateMilestone = (
    index: number,
    field: keyof MilestoneRow,
    value: string | number | Dayjs | null | undefined
  ) => {
    markDirty();
    setMilestones((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], [field]: value };
      // Realization follows the recognition month plus the credit period, unless set by hand.
      if (field === 'recognitionMonth') {
        next[index].realizationDate = realizationAfterRecognitionChange(
          prev[index].recognitionMonth, value as Dayjs | null, prev[index].realizationDate, realizationRule, 'day',
        );
      }
      return next;
    });
  };

  const selectForecastMilestone = (index: number, milestoneId: string | undefined) => {
    const forecastEntry = selectedForecast?.revenueEntries?.find(
      (entry) => entry.milestoneId === milestoneId
    );
    markDirty();
    setMilestones((prev) => {
      const next = [...prev];
      next[index] = {
        ...next[index],
        forecastMilestoneId: milestoneId,
        ...(forecastEntry ? {
          description: selectedForecast?.description || next[index].description,
          amount: forecastEntry.amount,
          recognitionMonth: dayjs(forecastEntry.recognitionDate),
          realizationDate: dayjs(forecastEntry.realizationDate),
        } : {}),
      };
      return next;
    });
  };

  /** Drop rows that came from a Forecast (and unmap saved ones) when its link is removed. */
  const clearForecastMilestones = () =>
    setMilestones((current) => {
      const kept = current
        .filter((row) => !isReplaceable(row))
        .map((row) => ({ ...row, forecastMilestoneId: undefined }));
      return kept.length > 0 ? kept : [EMPTY_MILESTONE];
    });

  /** Fill the milestone rows from the Forecast the user has just linked. */
  const handleForecastSelected = (forecastId?: string) => {
    setAutoCreate(false);
    if (forecastId === watchedForecastId) return;
    if (isEdit && forecastId && forecastId === persistedForecastId) {
      setMilestones(savedMilestones);
      return;
    }
    const keptRows = milestones.filter((row) => !isReplaceable(row));
    clearForecastMilestones();

    const option = forecastOptions.find((item) => item.forecast._id === forecastId);
    if (!option) return;
    const forecastRows: MilestoneRow[] = (option.forecast.revenueEntries || [])
      .filter((entry) => !!entry.milestoneId && option.milestoneIds.includes(entry.milestoneId))
      .map((entry) => ({
        forecastMilestoneId: entry.milestoneId,
        description: option.forecast.description || '',
        amount: entry.amount,
        recognitionMonth: dayjs(entry.recognitionDate),
        realizationDate: dayjs(entry.realizationDate),
      }));
    if (forecastRows.length === 0) return;
    if (keptRows.length === 0) {
      setMilestones(forecastRows);
      return;
    }
    if (sow?.linkedPOIds?.length) {
      message.info('This SoW has linked POs, so its milestones were kept. Map them to the Forecast milestones below.');
      return;
    }
    Modal.confirm({
      title: `Use the milestones from ${option.forecast.forecastId}?`,
      content: `This replaces the ${keptRows.length} milestone(s) already on this SoW with the Forecast's ${forecastRows.length}. Choose "Keep mine" to map them yourself.`,
      okText: 'Use Forecast milestones',
      cancelText: 'Keep mine',
      onOk: () => setMilestones(forecastRows),
    });
  };

  const addMilestone = () => {
    markDirty();
    setMilestones((prev) => [...prev, EMPTY_MILESTONE]);
  };

  const removeMilestone = (index: number) => {
    if (milestones.length === 1) {
      message.warning('At least one milestone is required');
      return;
    }
    markDirty();
    setMilestones((prev) => prev.filter((_, i) => i !== index));
  };

  const milestoneTotal = milestones.reduce((s, m) => s + (m.amount || 0), 0);

  // ── Mutation ──────────────────────────────────────────────────────────────────

  const mutation = useMutation({
    mutationFn: async (payload: CreateSOWPayload) => {
      const resp = isEdit
        ? await sowsApi.update(sow!._id, payload)
        : await sowsApi.create(payload);

      const savedId = (resp.data as any)?.data?._id;
      let uploadFailed = false;
      if (savedId && uploadFile?.originFileObj) {
        try {
          await sowsApi.uploadDocument(savedId, uploadFile.originFileObj);
        } catch {
          uploadFailed = true;
        }
      }
      return { resp, uploadFailed };
    },
    onSuccess: ({ uploadFailed }) => {
      if (uploadFailed) {
        message.warning(`SoW ${isEdit ? 'updated' : 'created'}, but the document could not be uploaded. Open the SoW and upload it again.`, 6);
      } else {
        message.success(isEdit ? 'SoW updated' : 'SoW created');
      }
      void refreshLinkedBreakdown();
      onSuccess();
    },
    onError: (err: any) => {
      const data = err?.response?.data;
      message.error(data?.message || data?.errors?.[0]?.msg || 'Failed to save SoW');
    },
  });

  const handleFinish = (values: any) => {
    // Name each incomplete milestone (its row and forecast milestone) and what it is missing.
    const incompleteMilestones = milestones.flatMap((m, index) => {
      const missing = [
        !m.description.trim() && 'description',
        !m.recognitionMonth && 'recognition month',
        !m.realizationDate && 'realization date',
        (!m.amount || m.amount <= 0) && 'amount above 0',
      ].filter(Boolean);
      return missing.length
        ? [`Milestone ${index + 1}${m.forecastMilestoneId ? ` (${m.forecastMilestoneId})` : ''}: ${missing.join(', ')}`]
        : [];
    });
    if (incompleteMilestones.length > 0) {
      message.error(`Complete the milestones. ${incompleteMilestones.join('; ')}`, 8);
      return;
    }

    const hasLinkedForecast = !!values.forecastId;

    // On CREATE: require either a linked forecast or explicit autoCreate opt-in.
    // On EDIT: skip this check so users can save field changes without touching forecast mapping.
    if (!isEdit && !hasLinkedForecast && !autoCreate) {
      message.warning('Please link a forecast or choose to auto-create one before saving');
      return;
    }

    const payload: CreateSOWPayload = {
      entityId: values.entityId,
      customerId: values.customerId,
      plantId: values.plantId,
      title: values.title,
      description: values.description,
      sowDate: values.sowDate.format('YYYY-MM-DD'),
      status: values.status,
      milestones: milestones.map((m) => ({
        _id: m._id,
        milestoneNo: m.milestoneNo,
        forecastMilestoneId: m.forecastMilestoneId,
        description: m.description,
        amount: m.amount!,
        recognitionDate: m.recognitionMonth!.format('YYYY-MM-DD'),
        realizationDate: m.realizationDate!.format('YYYY-MM-DD'),
      })),
      forecastId: values.forecastId || null,
      autoCreateForecast: autoCreate,
      ...(!isEdit ? { currency } : {}),
      notes: values.notes,
    };

    // Cancelling is confirmed first: the SoW's POs are cancelled with it.
    if (isEdit && values.status === 'cancelled' && sow?.status !== 'cancelled') {
      const poCount = sow?.linkedPOIds?.length || 0;
      Modal.confirm({
        title: `Cancel SoW ${sow?.sowId}?`,
        content: `Its milestones are left out of Revenue Outlook and Cashflow${poCount
          ? `, and its ${poCount === 1 ? 'PO is' : `${poCount} POs are`} cancelled with it. If a PO has issued invoices or also covers another SoW, the SoW cannot be cancelled`
          : ''}.`,
        okText: 'Cancel SoW',
        okButtonProps: { danger: true },
        cancelText: 'Keep SoW',
        onOk: () => mutation.mutate(payload),
      });
      return;
    }
    mutation.mutate(payload);
  };

  const refreshLinkedBreakdown = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ['forecast-milestone-breakdown'] }),
      qc.invalidateQueries({ queryKey: ['forecasts'] }),
      qc.invalidateQueries({ queryKey: ['sows'] }),
      qc.invalidateQueries({ queryKey: ['pos'] }),
      qc.invalidateQueries({ queryKey: ['dashboard-summary'] }),
    ]);
  };

  const syncSowMilestones = (savedSOW: SOW) => {
    setMilestones(toMilestoneRows(savedSOW));
    setSavedMilestones(toMilestoneRows(savedSOW));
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
    if (!draft || draft.key !== row.key || !sow) return;
    if (!Number.isFinite(draft.amount) || draft.amount <= 0) {
      message.error('Amount must be greater than zero');
      return;
    }
    if (!draft.recognitionMonth || !draft.realizationMonth) {
      message.error('Select both recognition and realization months');
      return;
    }
    const current = milestones.find((milestone) => milestone._id === row.sowMilestoneId);
    if (!row.sowMilestoneId || !current) {
      message.error('SoW milestone was not found');
      return;
    }

    setSavingBreakdownKey(row.key);
    try {
      // A milestone can span several rows (SoW, PO, Invoice). Changing one row's amount
      // moves the milestone total by the same difference; issued invoices never change.
      const invoicedOnPO = breakdownItems
        .filter((item) =>
          item.stage === 'invoiced'
          && item.poId === row.poId
          && item.sowId === row.sowId
          && item.sowMilestoneId === row.sowMilestoneId
        )
        .reduce((sum, item) => sum + item.amount, 0);
      const amountChanged = row.stage !== 'invoiced' && draft.amount !== row.amount;
      const response = await sowsApi.updateMilestone(sow._id, row.sowMilestoneId, {
        ...(row.stage === 'sow_only' ? { description: draft.description.trim() } : {}),
        recognitionDate: getRecognitionDate(draft.recognitionMonth)!,
        realizationDate: draft.realizationMonth.format('YYYY-MM-DD'),
        ...(amountChanged ? { amount: (current.amount || 0) + draft.amount - row.amount } : {}),
        ...(amountChanged && row.stage === 'po_only' && row.poId
          ? { poAllocation: { poId: row.poId, amount: draft.amount + invoicedOnPO } }
          : {}),
      });
      const savedSOW = response.data.data;
      if (!savedSOW) throw new Error('The updated SoW was not returned');
      syncSowMilestones(savedSOW);
      if (response.data.message) message.warning(response.data.message, 8);

      setEditingBreakdown(null);
      message.success('Milestone updated');
      await refreshLinkedBreakdown();
    } catch (error: any) {
      const data = error?.response?.data;
      message.error(data?.message || data?.errors?.[0]?.msg || error?.message || 'Failed to update milestone');
    } finally {
      setSavingBreakdownKey(null);
    }
  };

  const deleteBreakdownRow = async (row: ForecastMilestoneBreakdownItem) => {
    if (!sow || row.stage === 'invoiced' || row.stage === 'forecast_only') return;
    setSavingBreakdownKey(row.key);
    try {
      if (row.stage === 'sow_only' && row.sowId && row.sowMilestoneId) {
        const hasPOAllocation = breakdownItems.some((item) =>
          item.sowId === row.sowId
          && item.sowMilestoneId === row.sowMilestoneId
          && (item.stage === 'po_only' || item.stage === 'invoiced')
        );
        if (hasPOAllocation) throw new Error('Remove its PO allocations before deleting this SoW milestone');
        const sowResponse = await sowsApi.getById(row.sowId);
        const currentSOW = sowResponse.data.data;
        if (!currentSOW) throw new Error('SoW was not found');
        if (currentSOW.milestones.length <= 1) throw new Error('A SoW must retain at least one milestone');
        const updatedMilestones = currentSOW.milestones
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
        if (updatedMilestones.length === currentSOW.milestones.length) throw new Error('SoW milestone was not found');
        const response = await sowsApi.update(currentSOW._id, { milestones: updatedMilestones });
        const savedSOW = response.data.data;
        if (!savedSOW) throw new Error('The updated SoW was not returned');
        syncSowMilestones(savedSOW);
      } else if (row.stage === 'po_only' && row.poId && row.sowId && row.sowMilestoneId) {
        const hasInvoice = breakdownItems.some((item) =>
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
          if (milestoneAllocations.length === 0) return { sowId, amount: allocation.amount };
          return {
            sowId,
            amount: milestoneAllocations.reduce((sum, item) => sum + item.amount, 0),
            milestoneAllocations,
          };
        });
        if (!found) throw new Error('PO milestone allocation was not found');
        await posApi.update(po._id, { allocations });
      } else {
        throw new Error('This milestone row cannot be deleted here');
      }

      setEditingBreakdown(null);
      message.success('Milestone deleted');
      await refreshLinkedBreakdown();
    } catch (error: any) {
      const data = error?.response?.data;
      message.error(data?.message || data?.errors?.[0]?.msg || error?.message || 'Failed to delete milestone');
    } finally {
      setSavingBreakdownKey(null);
    }
  };

  const linkForecastMilestone = async (row: ForecastMilestoneBreakdownItem) => {
    if (!sow || !selectedForecast || !row.recognitionDate || !row.realizationDate) return;
    if (persistedForecastId !== selectedForecast._id) {
      message.error('Save the SoW Forecast link before mapping its payment milestones');
      return;
    }
    if (breakdownItems.some((item) => item.forecastMilestoneId === row.forecastMilestoneId && item.sowId)) {
      message.error('This payment milestone is already linked to a SoW');
      return;
    }

    setSavingBreakdownKey(row.key);
    try {
      const nextMilestones = [
        ...milestones,
        {
          forecastMilestoneId: row.forecastMilestoneId,
          description: row.description || selectedForecast.description || `Payment milestone ${row.forecastMilestoneId}`,
          amount: row.amount,
          recognitionMonth: dayjs(row.recognitionDate),
          realizationDate: dayjs(row.realizationDate),
        },
      ];
      const incomplete = nextMilestones.some((milestone) =>
        !milestone.description.trim()
        || !milestone.amount
        || !milestone.recognitionMonth
        || !milestone.realizationDate
      );
      if (incomplete) throw new Error('Complete all SoW milestone details before linking this payment milestone');
      const response = await sowsApi.update(sow._id, {
        milestones: nextMilestones.map((milestone) => ({
          _id: milestone._id,
          milestoneNo: milestone.milestoneNo,
          forecastMilestoneId: milestone.forecastMilestoneId,
          description: milestone.description,
          amount: milestone.amount!,
          recognitionDate: milestone.recognitionMonth!.format('YYYY-MM-DD'),
          realizationDate: milestone.realizationDate!.format('YYYY-MM-DD'),
        })),
      });
      const savedSOW = response.data.data;
      if (!savedSOW) throw new Error('The updated SoW was not returned');
      syncSowMilestones(savedSOW);
      message.success('Payment milestone linked to this SoW');
      await refreshLinkedBreakdown();
    } catch (error: any) {
      const data = error?.response?.data;
      message.error(data?.message || data?.errors?.[0]?.msg || error?.message || 'Failed to link payment milestone');
    } finally {
      setSavingBreakdownKey(null);
    }
  };

  const addLinkedForecastMilestone = async () => {
    if (!sow || !selectedForecast) return;
    if (persistedForecastId !== selectedForecast._id) {
      message.error('Save the SoW Forecast link before adding milestones');
      return;
    }
    if (
      !linkedMilestoneDescription.trim()
      || !linkedMilestoneAmount
      || linkedMilestoneAmount <= 0
      || !linkedMilestoneRecognitionMonth
      || !linkedMilestoneRealizationMonth
    ) {
      message.error('Enter a description, positive amount, recognition month, and realization month');
      return;
    }

    setSavingBreakdownKey('new-linked-milestone');
    try {
      const forecastResponse = await forecastsApi.getById(selectedForecast._id);
      const currentForecast = forecastResponse.data.data;
      if (!currentForecast) throw new Error('Forecast was not found');
      if (!currentForecast.revenueEntries?.length) {
        throw new Error('Legacy forecasts must be converted to dated milestones before adding another milestone');
      }

      const entries = [
        ...currentForecast.revenueEntries,
        {
          milestoneId: undefined,
          recognitionDate: getRecognitionDate(linkedMilestoneRecognitionMonth)!,
          realizationDate: linkedMilestoneRealizationMonth.startOf('month').format('YYYY-MM-DD'),
          amount: linkedMilestoneAmount,
        },
      ];
      const projection = entries.reduce((sum, entry) => sum + Number(entry.amount), 0);
      await forecastsApi.update(currentForecast._id, {
        revenueEntries: entries.map((entry) => ({
          milestoneId: entry.milestoneId,
          recognitionDate: entry.recognitionDate.slice(0, 10),
          realizationDate: entry.realizationDate.slice(0, 10),
          amount: entry.amount,
        })),
        projection,
        linkedSOWId: sow._id,
        linkedSOWMilestoneDescription: linkedMilestoneDescription.trim(),
        milestoneOrigin: 'S',
        fromUnassignedBalance: true,
      });

      const savedSOWResponse = await sowsApi.getById(sow._id);
      const savedSOW = savedSOWResponse.data.data;
      if (!savedSOW) throw new Error('The updated SoW was not returned');
      syncSowMilestones(savedSOW);
      setAddLinkedMilestoneOpen(false);
      setLinkedMilestoneDescription('');
      setLinkedMilestoneAmount(null);
      setLinkedMilestoneRecognitionMonth(null);
      setLinkedMilestoneRealizationMonth(null);
      const shortfall = Math.max(linkedMilestoneAmount - unassignedForecastBalance, 0);
      message.success(shortfall > 0
        ? `New milestone added. ${currency} ${shortfall.toLocaleString(undefined, AMOUNT_FORMAT)} more than the unassigned balance was added to the Forecast total`
        : 'New milestone added from the Forecast\'s unassigned balance');
      await refreshLinkedBreakdown();
    } catch (error: any) {
      const data = error?.response?.data;
      message.error(data?.message || data?.errors?.[0]?.msg || error?.message || 'Failed to add milestone');
    } finally {
      setSavingBreakdownKey(null);
    }
  };

  const breakdownStageLabels: Record<ForecastMilestoneStage, string> = {
    forecast_only: 'Forecast',
    sow_only: 'SoW',
    po_only: 'PO',
    invoiced: 'Invoice',
  };
  const getBreakdownStageLabel = (row: ForecastMilestoneBreakdownItem) => {
    const hasLinkedSOW = row.stage === 'forecast_only' && breakdownItems.some((item) =>
      item.forecastMilestoneId === row.forecastMilestoneId && !!item.sowId
    );
    return breakdownStageLabels[hasLinkedSOW ? 'sow_only' : row.stage];
  };
  const linkedBreakdownColumns = [
    {
      title: 'Stage',
      dataIndex: 'stage',
      key: 'stage',
      width: 180,
      render: (_: ForecastMilestoneStage, row: ForecastMilestoneBreakdownItem) => (
        <Tag>{getBreakdownStageLabel(row)}</Tag>
      ),
    },
    {
      title: 'Forecast',
      key: 'forecast',
      width: 130,
      render: () => selectedForecast?.forecastId || '—',
    },
    {
      title: 'Payment Milestone',
      dataIndex: 'forecastMilestoneId',
      key: 'forecastMilestoneId',
      width: 170,
    },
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
                editingBreakdown.recognitionMonth, month, editingBreakdown.realizationMonth, realizationRule, 'day',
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
      title: `Amount (${selectedForecast?.currency || currency})`,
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
      width: 150,
      fixed: 'right' as const,
      render: (_: unknown, row: ForecastMilestoneBreakdownItem) => {
        const isEditingRow = editingBreakdown?.key === row.key;
        const isBusy = savingBreakdownKey === row.key;
        const hasLinkedPO = row.stage === 'sow_only' && breakdownItems.some((item) =>
          item.sowId === row.sowId
          && item.sowMilestoneId === row.sowMilestoneId
          && (item.stage === 'po_only' || item.stage === 'invoiced')
        );
        const hasLinkedInvoice = row.stage === 'po_only' && breakdownItems.some((item) =>
          item.stage === 'invoiced'
          && item.poId === row.poId
          && item.sowMilestoneId === row.sowMilestoneId
        );
        const alreadyLinked = row.stage === 'forecast_only' && breakdownItems.some((item) =>
          item.forecastMilestoneId === row.forecastMilestoneId && !!item.sowId
        );
        const deleteBlockedReason = row.stage === 'invoiced'
          ? 'Issued invoice rows are protected'
          : hasLinkedPO
            ? 'Remove linked PO allocations first'
            : hasLinkedInvoice
              ? 'Remove the invoice allocation through the Invoice module first'
              : undefined;

        if (row.stage === 'forecast_only') {
          if (alreadyLinked) return <Text type="secondary">Linked</Text>;
          return (
            <Button
              size="small"
              type="primary"
              disabled={!!editingBreakdown || !!savingBreakdownKey}
              loading={isBusy}
              onClick={() => void linkForecastMilestone(row)}
            >
              Link to SoW
            </Button>
          );
        }
        if (isEditingRow) {
          return (
            <Space size={4}>
              <Button size="small" type="primary" loading={isBusy} onClick={() => void saveBreakdownEdit(row)}>
                Save
              </Button>
              <Button size="small" disabled={isBusy} onClick={() => setEditingBreakdown(null)}>
                Cancel
              </Button>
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

  // ── Desktop table columns ─────────────────────────────────────────────────────

  const milestoneColumns = [
    {
      title: 'Forecast No.',
      key: 'milestoneNo',
      width: 160,
      render: (_: unknown, _row: MilestoneRow, index: number) =>
        milestones[index].forecastMilestoneId || 'Not linked',
    },
    {
      title: 'Description',
      dataIndex: 'description',
      key: 'description',
      render: (_: string, _row: MilestoneRow, index: number) => (
        <Input
          value={milestones[index].description}
          placeholder="Milestone description"
          size="small"
          onChange={(e) => updateMilestone(index, 'description', e.target.value)}
        />
      ),
    },
    {
      title: `Amount (${currency})`,
      dataIndex: 'amount',
      key: 'amount',
      width: 140,
      render: (_: number, _row: MilestoneRow, index: number) => (
        <InputNumber
          value={milestones[index].amount}
          min={0}
          precision={0}
          size="small"
          style={{ width: '100%' }}
          onChange={(v) => updateMilestone(index, 'amount', v)}
        />
      ),
    },
    {
      title: (
        <div>
          <div>Recognition</div>
          <div style={{ fontSize: FONT_SIZE.xs, color: COLORS.textSecondary }}>(Submission Month)</div>
        </div>
      ),
      key: 'recognitionMonth',
      width: 170,
      render: (_: string, _row: MilestoneRow, index: number) => (
        <DatePicker
          picker="month"
          format="MMM YYYY"
          value={milestones[index].recognitionMonth}
          size="small"
          style={{ width: '100%' }}
          onChange={(date) => updateMilestone(index, 'recognitionMonth', date)}
        />
      ),
    },
    {
      title: 'FY / Quarter',
      key: 'period',
      width: 115,
      render: (_: unknown, _row: MilestoneRow, index: number) => {
        const period = getFYQuarter(milestones[index].recognitionMonth);
        return period ? `${period.fy} · ${period.quarter}` : <Text type="secondary">—</Text>;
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
      render: (_: string, _row: MilestoneRow, index: number) => (
        <DatePicker
          value={milestones[index].realizationDate}
          disabledDate={disableBeforeRecognition(milestones[index].recognitionMonth, 'day')}
          size="small"
          format="DD MMM YYYY"
          style={{ width: '100%' }}
          onChange={(date) => updateMilestone(index, 'realizationDate', date)}
        />
      ),
    },
    ...(forecastMilestones.length ? [{
      title: 'Forecast Milestone',
      key: 'forecastMilestoneId',
      width: 210,
      render: (_: unknown, _row: MilestoneRow, index: number) => (
        <Select
          allowClear
          size="small"
          value={milestones[index].forecastMilestoneId}
          placeholder="Map milestone"
          style={{ width: '100%' }}
          options={forecastMilestones.map((entry) => ({
            value: entry.milestoneId,
            disabled: mappedForecastMilestoneIds.includes(entry.milestoneId)
              && milestones[index].forecastMilestoneId !== entry.milestoneId,
            label: `${entry.milestoneId} · ${dayjs(entry.recognitionDate).format('MMM YYYY')}`,
          }))}
          onChange={(value) => selectForecastMilestone(index, value)}
        />
      ),
    }] : []),
    {
      title: '',
      key: 'del',
      width: 36,
      render: (_: unknown, _row: MilestoneRow, index: number) => (
        <Button size="small" danger icon={<DeleteOutlined />} onClick={() => removeMilestone(index)} />
      ),
    },
  ];

  // ─────────────────────────────────────────────────────────────────────────────

  return (
    <Drawer
      title={isEdit ? `Edit SoW: ${sow?.sowId}` : 'New SoW'}
      open={open}
      onClose={() => confirmClose(onClose, !!editingBreakdown)}
      maskClosable={false}
      width={isMobile ? '100%' : isEdit ? '92vw' : 900}
      destroyOnHidden
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>
            Total: <strong>{currency} {milestoneTotal.toLocaleString(undefined, AMOUNT_FORMAT)}</strong>
          </Text>
          <Space>
            <Button onClick={() => confirmClose(onClose, !!editingBreakdown)}>Cancel</Button>
            <Button type="primary" loading={mutation.isPending} onClick={() => form.submit()}>
              {isEdit ? 'Save Changes' : 'Create SoW'}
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
            rules={[{ required: true, message: 'Select the entity raising this SoW' }]}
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
                form.setFieldsValue({ plantId: undefined });
                // The linked forecast and milestones are kept; the user is asked to check them.
                if (form.getFieldValue('forecastId')) {
                  message.warning('Customer changed. The linked forecast and its milestones are kept. Check that they belong to this customer and site.', 6);
                }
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
              onChange={(id) => {
                setSelectedPlantId(id);
                // The linked forecast and milestones are kept; the user is asked to check them.
                if (form.getFieldValue('forecastId')) {
                  message.warning('Site changed. The linked forecast and its milestones are kept. Check that they belong to this site.', 6);
                }
              }}
            />
          </Form.Item>
        </div>

        {selectedPlantId && (
          <Alert
            type="info"
            showIcon={false}
            style={{ marginBottom: 16, padding: '6px 12px' }}
            message={
              <Space wrap size={6} style={{ fontSize: FONT_SIZE.sm }}>
                <Text style={{ fontSize: FONT_SIZE.sm }}>Currency for this SoW:</Text>
                {isEdit ? (
                  <>
                    <Tag color="blue">{currency}</Tag>
                    <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>(set when the SoW was created)</Text>
                  </>
                ) : (
                  <>
                    <Select
                      size="small"
                      value={currency}
                      style={{ width: 90 }}
                      options={CURRENCY_OPTIONS}
                      onChange={(value: Currency) => {
                        setCurrencyOverride(value === siteCurrency ? undefined : value);
                        // A linked forecast that cannot take this currency is unlinked.
                        const option = forecastOptions.find((item) => item.forecast._id === form.getFieldValue('forecastId'));
                        if (option && option.forecast.currency !== value && option.otherSOWCount > 0) {
                          form.setFieldValue('forecastId', undefined);
                          clearForecastMilestones();
                        }
                      }}
                    />
                    <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>
                      {currency === siteCurrency
                        ? (plants.find((p) => p._id === selectedPlantId)?.currency
                          ? '(from site configuration)'
                          : '(inherited from customer default)')
                        : `(overrides the default ${siteCurrency}; the PO and invoices will use ${currency} too)`}
                    </Text>
                  </>
                )}
              </Space>
            }
          />
        )}

        {/* ── SOW Details ─────────────────────────────────────────────── */}
        <SectionLabel>SoW Details</SectionLabel>

        <Form.Item name="title" label="Title" rules={[{ required: true, message: 'Title is required' }]}>
          <Input placeholder="e.g. SFS Phase 2 Implementation & Support" maxLength={200} />
        </Form.Item>

        <Form.Item name="description" label="Description">
          <Input.TextArea
            rows={2}
            placeholder="Brief description of scope and deliverables…"
            maxLength={500}
          />
        </Form.Item>

        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
          <Form.Item
            name="sowDate"
            label="SoW Date"
            rules={[{ required: true, message: 'Select the SoW date' }]}
            style={{ flex: '1 1 200px', maxWidth: 240 }}
          >
            <DatePicker format="DD MMM YYYY" style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item
            label="Created"
            style={{ flex: '1 1 200px', maxWidth: 240 }}
            extra={isEdit ? undefined : 'Set when the SoW is saved'}
          >
            <Input value={sow?.createdAt ? dayjs(sow.createdAt).format('DD MMM YYYY') : ''} placeholder="—" disabled />
          </Form.Item>
        </div>

        <Form.Item
          name="status"
          label="SoW Status"
          initialValue="draft"
          style={{ maxWidth: 320 }}
          extra="Changes to Signed automatically when a PO is linked"
        >
          <Select options={SOW_STATUS_OPTIONS} />
        </Form.Item>

        {/* ── Document Upload ──────────────────────────────────────────── */}
        <SectionLabel>Document</SectionLabel>
        <Text type="secondary" style={{ fontSize: FONT_SIZE.sm, display: 'block', marginBottom: 12 }}>
          Attach a Word or PDF document. You can also upload a new version after saving.
        </Text>

        <Upload
          accept=".pdf,.doc,.docx"
          maxCount={1}
          beforeUpload={() => false}
          fileList={uploadFile ? [uploadFile] : []}
          onChange={({ fileList }) => { markDirty(); setUploadFile(fileList.length > 0 ? fileList[fileList.length - 1] : null); }}
          onRemove={() => { markDirty(); setUploadFile(null); }}
        >
          <Button icon={<UploadOutlined />}>Select File (PDF / Word)</Button>
        </Upload>

        {/* ── Forecast choice ──────────────────────────────────────────── */}
        <SectionLabel>Forecast</SectionLabel>
        {!isEdit && (
          <Form.Item label="Forecast setup">
            <Radio.Group
              value={autoCreate ? 'autoCreate' : 'select'}
              optionType="button"
              buttonStyle="solid"
              onChange={(event) => {
                const createForecast = event.target.value === 'autoCreate';
                markDirty();
                setAutoCreate(createForecast);
                if (createForecast) {
                  form.setFieldValue('forecastId', undefined);
                  setMilestones((current) => current.map((milestone) => ({
                    ...milestone,
                    forecastMilestoneId: undefined,
                  })));
                }
              }}
              options={[
                { label: 'Select existing Forecast', value: 'select' },
                { label: 'Auto-create Forecast from milestones', value: 'autoCreate' },
              ]}
            />
          </Form.Item>
        )}

        {(!autoCreate || isEdit) && (
          <Form.Item
            name="forecastId"
            label="Link to Forecast"
            extra={
              !selectedCustomerId
                ? 'Select a customer and site to see eligible forecasts'
                : !selectedPlantId
                  ? 'Select a site to see eligible forecasts'
                  : (
                    <>
                      Its unallocated milestones are filled in below. Changes to their amounts and dates also update the Forecast.
                      {selectedForecast && selectedForecast.currency !== currency && (
                        <div style={{ color: '#d46b08' }}>
                          {selectedForecast.forecastId} is in {selectedForecast.currency}. It has no other SoW, so it will
                          switch to {currency} when you save (amounts are not converted).
                        </div>
                      )}
                      {hiddenForCurrency > 0 && (
                        <div>
                          {hiddenForCurrency} forecast{hiddenForCurrency === 1 ? ' is' : 's are'} not listed because
                          {hiddenForCurrency === 1 ? ' it holds' : ' they hold'} SoWs in another currency.
                          A forecast holds one currency: create a new forecast for this {currency} SoW.
                        </div>
                      )}
                    </>
                  )
            }
          >
            <Select
              showSearch
              allowClear
              loading={isForecastOptionsLoading}
              placeholder="Select a forecast with unallocated milestones"
              disabled={!selectedCustomerId || !selectedPlantId}
              options={[...availableForecasts, ...(mismatchedForecast ? [mismatchedForecast] : [])].map((f) => ({
                value: f._id,
                searchLabel: `${f.forecastId} ${f.title ?? ''} ${f.description ?? ''}`.toLowerCase(),
                label: (
                  <div style={{ lineHeight: '1.3' }}>
                    <div>
                      <Text code style={{ fontSize: FONT_SIZE.sm }}>{f.forecastId}</Text>
                      <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, marginLeft: 6 }}>
                        {f.fy} · {f.currency} {(f.projection ?? f.totalValue).toLocaleString(undefined, AMOUNT_FORMAT)}
                      </Text>
                    </div>
                    {(f.title || f.description) && (
                      <div style={{ color: COLORS.textSecondary, fontSize: FONT_SIZE.xs, marginTop: 1 }}>
                        {f.title || f.description}
                      </div>
                    )}
                  </div>
                ),
              }))}
              filterOption={(input, option: any) =>
                (option?.searchLabel ?? '').includes(input.toLowerCase())
              }
              onChange={handleForecastSelected}
            />
          </Form.Item>
        )}

        {mismatchedForecast && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 16 }}
            message="Check the linked forecast"
            description={`${mismatchedForecast.forecastId} belongs to another customer or site than the one selected. Check the forecast, its milestones and any PO on them. A SoW can only be saved against a forecast of its own customer and site, so link another forecast or change the customer or site back.`}
          />
        )}
        {autoCreate && !isEdit && (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 16 }}
            message="A new Forecast will be created"
            description="Add milestone rows below and enter their dates and amounts. The new Forecast will use these milestone values."
          />
        )}
        {selectedCustomerId && selectedPlantId && !isForecastOptionsLoading && isForecastOptionsError && (
          <Alert
            type="error"
            showIcon
            style={{ marginBottom: 16 }}
            message="Unable to load eligible Forecasts"
            description="Please try again before selecting a Forecast."
          />
        )}
        {!autoCreate && selectedCustomerId && selectedPlantId && !isForecastOptionsLoading
          && !isForecastOptionsError && availableForecasts.length === 0 && (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 16 }}
            message="No eligible existing Forecasts"
            description="There are no active Forecasts for this customer and site with unallocated milestones. Choose auto-create to create a Forecast from the SoW milestones."
          />
        )}
        {selectedForecast && forecastMilestones.length === 0 && (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 16 }}
            message="No Forecast milestones available to map"
            description="Choose another eligible Forecast or auto-create a Forecast from the SoW milestones."
          />
        )}

        {/* ── Milestones ───────────────────────────────────────────────── */}
        <SectionLabel>
          Milestones
          <Tag style={{ marginLeft: 8, fontWeight: 400, textTransform: 'none', letterSpacing: 0 }}>
            {milestones.length}
          </Tag>
        </SectionLabel>
        <Text type="secondary" style={{ fontSize: FONT_SIZE.sm, display: 'block', marginBottom: 12 }}>
          {canShowLinkedBreakdown
            ? 'Payment milestones linked to this SoW. Changes to amounts and dates also update the Forecast and PO.'
            : 'Add the revenue milestones for this SoW. Recognition month determines the FY.'}
          {' '}Amounts in <Tag>{currency}</Tag>
          Total: <strong>{currency} {milestoneTotal.toLocaleString(undefined, AMOUNT_FORMAT)}</strong>
        </Text>

        {canShowLinkedBreakdown ? (
          <>
            {isBreakdownError ? (
              <Alert
                type="error"
                showIcon
                message="Unable to load Forecast milestone details"
              />
            ) : (
              <Table
                dataSource={sowBreakdownRows}
                columns={linkedBreakdownColumns}
                rowKey="key"
                loading={isBreakdownLoading}
                pagination={false}
                size="small"
                scroll={{ x: 1640 }}
                locale={{ emptyText: 'No linked or available payment milestones.' }}
              />
            )}
            <Button
              type="primary"
              icon={<PlusOutlined />}
              disabled={!!editingBreakdown || !!savingBreakdownKey}
              onClick={() => setAddLinkedMilestoneOpen(true)}
              style={{ marginTop: 12 }}
            >
              Add Additional Milestone
            </Button>
            <Modal
              title="Add milestone to linked Forecast and SoW"
              open={addLinkedMilestoneOpen}
              onCancel={() => setAddLinkedMilestoneOpen(false)}
              onOk={() => void addLinkedForecastMilestone()}
              confirmLoading={savingBreakdownKey === 'new-linked-milestone'}
              okText="Add Milestone"
            >
              <Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
                This adds a new payment milestone to the linked Forecast and {sow?.sowId}. Its amount is taken
                from the Forecast milestones not yet linked to a SoW; only an amount above that balance increases
                the Forecast total.
              </Text>
              <Text style={{ display: 'block', marginBottom: 12 }}>
                Unassigned balance: <Text strong>{currency} {unassignedForecastBalance.toLocaleString(undefined, AMOUNT_FORMAT)}</Text>
              </Text>
              <div style={{ marginBottom: 12 }}>
                <Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>Description</Text>
                <Input
                  value={linkedMilestoneDescription}
                  onChange={(event) => setLinkedMilestoneDescription(event.target.value)}
                  maxLength={200}
                />
              </div>
              <div style={{ marginBottom: 12 }}>
                <Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>Recognition month</Text>
                <DatePicker
                  picker="month"
                  value={linkedMilestoneRecognitionMonth}
                  format="MMM YYYY"
                  style={{ width: '100%' }}
                  onChange={(month) => {
                    setLinkedMilestoneRealizationMonth(realizationAfterRecognitionChange(
                      linkedMilestoneRecognitionMonth, month, linkedMilestoneRealizationMonth, realizationRule, 'month',
                    ));
                    setLinkedMilestoneRecognitionMonth(month);
                  }}
                />
              </div>
              <div style={{ marginBottom: 12 }}>
                <Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>Realization month</Text>
                <DatePicker
                  picker="month"
                  value={linkedMilestoneRealizationMonth}
                  disabledDate={disableBeforeRecognition(linkedMilestoneRecognitionMonth, 'month')}
                  format="MMM YYYY"
                  style={{ width: '100%' }}
                  onChange={setLinkedMilestoneRealizationMonth}
                />
              </div>
              <div>
                <Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>Amount ({currency})</Text>
                <InputNumber
                  value={linkedMilestoneAmount}
                  min={1}
                  precision={0}
                  style={{ width: '100%' }}
                  onChange={setLinkedMilestoneAmount}
                />
              </div>
            </Modal>
          </>
        ) : (
          <>
            {isEdit && persistedForecastId && selectedForecast && persistedForecastId !== selectedForecast._id && (
              <Alert
                type="info"
                showIcon
                style={{ marginBottom: 12 }}
                message={`These milestones will be linked to ${selectedForecast.forecastId} when you save`}
              />
            )}
            {isMobile ? (
              milestones.map((row, index) => (
                <MilestoneCard
                  key={index}
                  row={row}
                  index={index}
                  currency={currency}
                  update={updateMilestone}
                  selectForecastMilestone={selectForecastMilestone}
                  remove={removeMilestone}
                  forecastMilestones={forecastMilestones}
                  mappedIds={mappedForecastMilestoneIds}
                />
              ))
            ) : (
              <Table
                dataSource={milestones.map((m, i) => ({ ...m, key: i }))}
                columns={milestoneColumns}
                pagination={false}
                size="small"
                scroll={{ x: 1180 }}
                style={{ marginBottom: 8 }}
                summary={() => (
                  <Table.Summary.Row>
                    <Table.Summary.Cell index={0} colSpan={2}>
                      <Text strong style={{ fontSize: FONT_SIZE.sm }}>Total</Text>
                    </Table.Summary.Cell>
                    <Table.Summary.Cell index={2}>
                      <Text strong style={{ fontSize: FONT_SIZE.md, color: COLORS.primary }}>
                        {currency} {milestoneTotal.toLocaleString(undefined, AMOUNT_FORMAT)}
                      </Text>
                    </Table.Summary.Cell>
                    <Table.Summary.Cell index={3} colSpan={milestoneColumns.length - 3} />
                  </Table.Summary.Row>
                )}
              />
            )}

            <Button
              type="dashed"
              icon={<PlusOutlined />}
              onClick={addMilestone}
              size="small"
              style={{ marginBottom: 16, width: isMobile ? '100%' : 'auto' }}
            >
              Add Milestone
            </Button>
          </>
        )}

        {/* ── Notes ─────────────────────────────────────────────────────── */}
        <Divider style={{ margin: '16px 0 12px' }} />
        <Form.Item name="notes" label="Notes">
          <Input.TextArea
            rows={2}
            placeholder="Any additional context for this SoW…"
            maxLength={500}
            showCount
          />
        </Form.Item>
      </Form>
      {sow && <StatusActivityHistory entityType="sow" entityId={sow._id} />}
    </Drawer>
  );
}

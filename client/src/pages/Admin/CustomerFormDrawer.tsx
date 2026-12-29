import { useEffect } from 'react';
import { useUnsavedChanges } from '@/hooks/useUnsavedChanges';
import { describeRealizationRule } from '@/utils/creditPeriod';
import {
  Drawer, Form, Input, Select, InputNumber, Button, Divider,
  Typography, message,
} from 'antd';
import { useMutation } from '@tanstack/react-query';
import { customersApi, CreateCustomerPayload } from '@/api/customers';
import { Customer } from '@/types';
import { INDUSTRIES, COUNTRIES, CURRENCY_OPTIONS } from '@/constants/masterData';
import { useFormDrawerWidth } from '@/hooks/useFormDrawerWidth';

const { Text } = Typography;

/** Form values: the realization rule is edited as a type plus two numbers. */
type FormValues = CreateCustomerPayload & {
  realizationRuleType?: 'credit' | 'fixed';
  realizationMonthsAfter?: number;
  realizationDayOfMonth?: number;
};

interface Props {
  open: boolean;
  customer: Customer | null;  // null = create mode
  onClose: () => void;
  onSuccess: (customer: Customer) => void;
}

export default function CustomerFormDrawer({ open, customer, onClose, onSuccess }: Props) {
  const drawerWidth = useFormDrawerWidth();
  const { markDirty, confirmClose } = useUnsavedChanges(open, customer?._id);
  const [form] = Form.useForm<FormValues>();
  const ruleType = Form.useWatch('realizationRuleType', form);
  const monthsAfter = Form.useWatch('realizationMonthsAfter', form);
  const dayOfMonth = Form.useWatch('realizationDayOfMonth', form);
  const isEdit = !!customer;

  useEffect(() => {
    if (open) {
      if (customer) {
        form.setFieldsValue({
          code: customer.code,
          name: customer.name,
          displayName: customer.displayName,
          industry: customer.industry,
          parentGroup: customer.parentGroup,
          website: customer.website,
          pan: customer.pan,
          defaultCurrency: customer.defaultCurrency,
          defaultCreditPeriodDays: customer.defaultCreditPeriodDays,
          realizationRuleType: customer.realizationRule ? 'fixed' : 'credit',
          realizationMonthsAfter: customer.realizationRule?.monthsAfter ?? 3,
          realizationDayOfMonth: customer.realizationRule?.dayOfMonth ?? 5,
          hqCountry: customer.hqCountry,
          hqCity: customer.hqCity,
          notes: customer.notes,
        });
      } else {
        form.resetFields();
        form.setFieldsValue({
          defaultCurrency: 'USD', defaultCreditPeriodDays: 30,
          realizationRuleType: 'credit', realizationMonthsAfter: 3, realizationDayOfMonth: 5,
        });
      }
    }
  }, [open, customer, form]);

  const mutation = useMutation({
    mutationFn: (values: CreateCustomerPayload) =>
      isEdit
        ? customersApi.update(customer!._id, values)
        : customersApi.create(values),
    onSuccess: (res) => {
      const saved = res.data?.data as Customer;
      message.success(isEdit ? 'Customer updated' : 'Customer created');
      onSuccess(saved);
    },
    onError: (err: any) => {
      const data = err?.response?.data;
      const fieldMessages: Record<string, string> = {
        code: 'Invalid Customer Code',
        name: 'Customer name is required',
        defaultCurrency: 'Please select a valid currency',
        defaultCreditPeriodDays: 'Credit period must be a non-negative number',
      };
      const firstErrorPath: string | undefined = data?.errors?.[0]?.path;
      const msg =
        (firstErrorPath && fieldMessages[firstErrorPath])
        ?? data?.message
        ?? 'Something went wrong';
      message.error(msg);
    },
  });

  const handleSubmit = ({ realizationRuleType, realizationMonthsAfter, realizationDayOfMonth, ...values }: FormValues) => {
    mutation.mutate({
      ...values,
      realizationRule: realizationRuleType === 'fixed'
        ? { monthsAfter: Number(realizationMonthsAfter), dayOfMonth: Number(realizationDayOfMonth) }
        : null,
    });
  };

  return (
    <Drawer
      title={isEdit ? `Edit Customer: ${customer?.name}` : 'New Customer'}
      open={open}
      onClose={() => confirmClose(onClose)}
      maskClosable={false}
      width={drawerWidth}
      destroyOnClose
      footer={
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button onClick={() => confirmClose(onClose)}>Cancel</Button>
          <Button
            type="primary"
            loading={mutation.isPending}
            onClick={() => form.submit()}
          >
            {isEdit ? 'Save Changes' : 'Create Customer'}
          </Button>
        </div>
      }
    >
      <Form
        form={form}
        onValuesChange={markDirty}
        layout="vertical"
        onFinish={handleSubmit}
        requiredMark="optional"
        size="middle"
      >
        {/* ── Basic Information ─────────────────────────────────────── */}
        <Text strong style={{ fontSize: 12, color: '#8c8c8c', textTransform: 'uppercase', letterSpacing: 0.5 }}>
          Basic Information
        </Text>
        <Divider style={{ marginTop: 8, marginBottom: 16 }} />

        <Form.Item
          name="code"
          label="Customer Code"
          normalize={(v: string) => v?.toUpperCase()}
          rules={[
            { required: true, message: 'Code is required' },
            { pattern: /^[A-Z0-9_-]{2,20}$/, message: '2–20 characters: letters, numbers, dash, underscore' },
          ]}
          extra={isEdit ? 'Code cannot be changed after creation' : 'Short unique identifier e.g. TATA, ACC-IN'}
        >
          <Input
            placeholder="e.g. TATA001"
            disabled={isEdit}
            maxLength={20}
          />
        </Form.Item>

        <Form.Item
          name="name"
          label="Legal Entity Name"
          rules={[{ required: true, message: 'Customer name is required' }]}
        >
          <Input placeholder="e.g. Tata Steel Limited" maxLength={100} />
        </Form.Item>

        <Form.Item
          name="displayName"
          label="Display Name"
          extra="Short friendly name used in lists and reports"
        >
          <Input placeholder="e.g. Tata Steel" maxLength={60} />
        </Form.Item>

        <Form.Item name="industry" label="Industry">
          <Select
            showSearch
            placeholder="Select industry"
            options={INDUSTRIES.map((i) => ({ value: i, label: i }))}
            allowClear
          />
        </Form.Item>

        <Form.Item name="parentGroup" label="Parent Group / Conglomerate">
          <Input placeholder="e.g. Tata Group" maxLength={80} />
        </Form.Item>

        <Form.Item
          name="website"
          label="Website"
          rules={[{ type: 'url', message: 'Enter a valid URL' }]}
        >
          <Input placeholder="https://www.example.com" />
        </Form.Item>

        <Form.Item
          name="pan"
          label="PAN Number"
          extra="Indian Permanent Account Number (company level)"
          normalize={(v?: string) => (typeof v === 'string' ? v.toUpperCase() : v)}
          rules={[
            {
              pattern: /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/,
              message: 'PAN format: AAAAA9999A',
            },
          ]}
        >
          <Input placeholder="e.g. AABCT1234A" maxLength={10} style={{ textTransform: 'uppercase' }} />
        </Form.Item>

        {/* ── Headquarters ──────────────────────────────────────────── */}
        <Text strong style={{ fontSize: 12, color: '#8c8c8c', textTransform: 'uppercase', letterSpacing: 0.5 }}>
          Headquarters
        </Text>
        <Divider style={{ marginTop: 8, marginBottom: 16 }} />

        <Form.Item name="hqCountry" label="Country">
          <Select
            showSearch
            placeholder="Select country"
            options={COUNTRIES.map((c) => ({ value: c.name, label: c.name }))}
            filterOption={(input, option) =>
              (option?.label as string)?.toLowerCase().includes(input.toLowerCase())
            }
            allowClear
          />
        </Form.Item>

        <Form.Item name="hqCity" label="City">
          <Input placeholder="e.g. Mumbai" maxLength={60} />
        </Form.Item>

        {/* ── Commercial Defaults ───────────────────────────────────── */}
        <Text strong style={{ fontSize: 12, color: '#8c8c8c', textTransform: 'uppercase', letterSpacing: 0.5 }}>
          Commercial Defaults
        </Text>
        <Divider style={{ marginTop: 8, marginBottom: 4 }} />
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 16 }}>
          Applied to all sites unless overridden at the site level.
        </Text>

        <Form.Item
          name="defaultCurrency"
          label="Default Currency"
          rules={[{ required: true, message: 'Currency is required' }]}
        >
          <Select options={CURRENCY_OPTIONS} />
        </Form.Item>

        <Form.Item
          name="defaultCreditPeriodDays"
          label="Default Credit Period"
          rules={[{ required: true, message: 'Credit period is required' }]}
        >
          <InputNumber
            min={0}
            max={365}
            addonAfter="days"
            style={{ width: '100%' }}
            placeholder="30"
          />
        </Form.Item>

        <Form.Item
          name="realizationRuleType"
          label="Realization Date Rule"
          extra="How a milestone's expected cash (realization) date is filled in from its recognition month. Applies to new or changed milestones; it can still be changed by hand."
        >
          <Select
            options={[
              { value: 'credit', label: 'Recognition date + credit period' },
              { value: 'fixed', label: 'Fixed day of a later month' },
            ]}
          />
        </Form.Item>
        {ruleType === 'fixed' && (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', columnGap: 12 }}>
              <Form.Item
                name="realizationMonthsAfter"
                label="Months after recognition"
                rules={[{ required: true, message: 'Required' }]}
              >
                <InputNumber min={0} max={24} precision={0} style={{ width: '100%' }} />
              </Form.Item>
              <Form.Item
                name="realizationDayOfMonth"
                label="Day of that month"
                rules={[{ required: true, message: 'Required' }]}
              >
                <InputNumber min={1} max={31} precision={0} style={{ width: '100%' }} />
              </Form.Item>
            </div>
            {monthsAfter != null && dayOfMonth != null && (
              <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: -12, marginBottom: 16 }}>
                Realization on the {describeRealizationRule({ monthsAfter, dayOfMonth })}
                {monthsAfter === 3 && dayOfMonth === 5 ? ' (e.g. recognized in January → 5 April).' : '.'}
                {' '}Used instead of the credit period at every site of this customer.
              </Text>
            )}
          </>
        )}

        {/* ── Notes ─────────────────────────────────────────────────── */}
        <Form.Item name="notes" label="Notes">
          <Input.TextArea rows={3} placeholder="Any additional notes about this customer…" maxLength={500} showCount />
        </Form.Item>
      </Form>
    </Drawer>
  );
}

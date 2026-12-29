import { useEffect } from 'react';
import {
  Grid,
  Row, Col, Form, Input, Button, Typography, Checkbox, Divider,
  Card, message, Empty, Tooltip,
} from 'antd';
import { PlusOutlined, DeleteOutlined, SaveOutlined, StarOutlined } from '@ant-design/icons';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { customersApi } from '@/api/customers';
import { Customer, ContactPerson } from '@/types';

const { Title, Text } = Typography;

interface Props {
  customer: Customer;
}

export default function ContactsTab({ customer }: Props) {
  const qc = useQueryClient();
  const [form] = Form.useForm<{ contacts: ContactPerson[] }>();
  const isWide = Grid.useBreakpoint().md !== false;

  useEffect(() => {
    form.setFieldsValue({ contacts: customer.corporateContacts || [] });
  }, [customer, form]);

  const mutation = useMutation({
    mutationFn: (contacts: ContactPerson[]) =>
      customersApi.saveContacts(customer._id, contacts),
    onSuccess: () => {
      message.success('Contacts saved');
      qc.invalidateQueries({ queryKey: ['customer', customer._id] });
    },
    onError: (err: any) => {
      message.error(err?.response?.data?.message || 'Save failed');
    },
  });

  return (
    <Card size="small" styles={{ body: { padding: 16 } }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12 }}>
        <div>
          <Title level={5} style={{ margin: 0 }}>Corporate Contacts</Title>
          <Text type="secondary" style={{ fontSize: 12 }}>
            C-level, procurement, and corporate-wide contacts. Site-specific contacts are managed within each site.
          </Text>
        </div>
        <Button
          type="primary"
          icon={<SaveOutlined />}
          loading={mutation.isPending}
          onClick={() => form.submit()}
        >
          Save
        </Button>
      </div>

      <Form
        form={form}
        layout="vertical"
        onFinish={(values) => mutation.mutate(values.contacts || [])}
      >
        <Form.List name="contacts">
          {(fields, { add, remove }) => (
            <>
              {/* Column headings on wide screens; on phones each field shows its placeholder. */}
              {fields.length > 0 && isWide && (
                <Row gutter={8} style={{ marginBottom: 4 }}>
                  <Col md={6}><Text style={{ fontSize: 11, color: '#8c8c8c' }}>NAME *</Text></Col>
                  <Col md={6}><Text style={{ fontSize: 11, color: '#8c8c8c' }}>EMAIL *</Text></Col>
                  <Col md={4}><Text style={{ fontSize: 11, color: '#8c8c8c' }}>PHONE</Text></Col>
                  <Col md={4}><Text style={{ fontSize: 11, color: '#8c8c8c' }}>DESIGNATION</Text></Col>
                  <Col md={2} style={{ textAlign: 'center' }}>
                    <Tooltip title="Primary contact">
                      <StarOutlined style={{ color: '#faad14' }} />
                    </Tooltip>
                  </Col>
                  <Col md={2} />
                </Row>
              )}

              {fields.map(({ key, name }) => (
                <div key={key}>
                  <Row gutter={[8, 8]} align="top" style={{ marginBottom: 8 }}>
                    <Col xs={24} md={6}>
                      <Form.Item
                        name={[name, 'name']}
                        style={{ marginBottom: 0 }}
                        rules={[{ required: true, message: 'Name required' }]}
                      >
                        <Input placeholder="Full name" maxLength={80} />
                      </Form.Item>
                    </Col>
                    <Col xs={24} md={6}>
                      <Form.Item
                        name={[name, 'email']}
                        style={{ marginBottom: 0 }}
                        rules={[
                          { required: true, message: 'Email required' },
                          { type: 'email', message: 'Invalid email' },
                        ]}
                      >
                        <Input placeholder="email@company.com" />
                      </Form.Item>
                    </Col>
                    <Col xs={12} md={4}>
                      <Form.Item name={[name, 'phone']} style={{ marginBottom: 0 }}>
                        <Input placeholder="Phone" />
                      </Form.Item>
                    </Col>
                    <Col xs={12} md={4}>
                      <Form.Item name={[name, 'designation']} style={{ marginBottom: 0 }}>
                        <Input placeholder="Designation, e.g. CFO" maxLength={60} />
                      </Form.Item>
                    </Col>
                    <Col xs={20} md={2} style={{ textAlign: isWide ? 'center' : 'left', paddingTop: 4 }}>
                      <Form.Item name={[name, 'isPrimary']} noStyle valuePropName="checked">
                        <Checkbox>{!isWide && 'Primary contact'}</Checkbox>
                      </Form.Item>
                    </Col>
                    <Col xs={4} md={2} style={{ textAlign: 'right', paddingTop: 4 }}>
                      <Tooltip title="Delete contact">
                        <Button
                          size="small"
                          danger
                          aria-label="Delete contact"
                          icon={<DeleteOutlined />}
                          onClick={() => remove(name)}
                        />
                      </Tooltip>
                    </Col>
                  </Row>
                  {fields.length > 1 && <Divider style={{ margin: '0 0 8px' }} />}
                </div>
              ))}

              {fields.length === 0 && (
                <Empty
                  description="No corporate contacts added yet"
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  style={{ marginBottom: 16 }}
                />
              )}

              <Button
                type="dashed"
                icon={<PlusOutlined />}
                onClick={() => add({ name: '', email: '', phone: '', designation: '', isPrimary: false })}
              >
                Add Contact
              </Button>
            </>
          )}
        </Form.List>
      </Form>
    </Card>
  );
}

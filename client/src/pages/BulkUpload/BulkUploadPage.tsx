import { useState } from 'react';
import {
  Card, Typography, Button, Upload, Space, Alert, Table, Steps, Progress, Modal, Statistic, Row, Col, message,
} from 'antd';
import { UploadOutlined, DownloadOutlined, FileExcelOutlined, CheckCircleOutlined } from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import type { UploadFile } from 'antd/es/upload/interface';
import { entitiesApi } from '@/api/entities';
import { customersApi } from '@/api/customers';
import { customerPlantsApi } from '@/api/customerPlants';
import { posApi } from '@/api/pos';
import { invoicesApi } from '@/api/invoices';
import { Customer, CustomerPlant, Entity, Invoice, PO } from '@/types';
import { fetchAllPages } from '@/utils/bulkRules';
import { saveBlob } from '@/utils/excelBulk';
import {
  ImportRefData, CheckResult, ImportProgress, ImportOutcome,
  generateTemplate, checkWorkbook, markProblems, runImport, columnName,
} from '@/utils/historicalImport';
import { FONT_SIZE } from '@/constants/theme';

const { Title, Text, Paragraph } = Typography;

async function loadRefData(): Promise<ImportRefData> {
  const [eRes, cRes, pRes, pos, invoices] = await Promise.all([
    entitiesApi.list(),
    customersApi.list({ isActive: true, limit: 500 }),
    customerPlantsApi.listAll(),
    fetchAllPages<PO>((page, limit) => posApi.list({ page, limit })),
    fetchAllPages<Invoice>((page, limit) => invoicesApi.list({ page, limit })),
  ]);
  return {
    entities: ((eRes.data as any)?.data || []) as Entity[],
    customers: ((cRes.data as any)?.data || []) as Customer[],
    plants: ((pRes.data as any)?.data || []) as CustomerPlant[],
    pos,
    invoices,
  };
}

const serverMessage = (err: unknown) =>
  (err as { response?: { data?: { message?: string } } })?.response?.data?.message || (err as Error)?.message || 'Unknown error';

/** Bulk Upload: past Forecasts, SoWs, POs, Invoices and Receipts from one workbook. */
export default function BulkUploadPage() {
  const qc = useQueryClient();
  const [downloading, setDownloading] = useState(false);
  const [checking, setChecking] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
  const importing = !!progress && !outcome;

  const downloadTemplate = async () => {
    setDownloading(true);
    try {
      saveBlob(await generateTemplate(await loadRefData()), 'past-records-template.xlsx');
    } catch (err) {
      message.error(`Could not prepare the template: ${serverMessage(err)}`);
    } finally {
      setDownloading(false);
    }
  };

  const checkFile = async (picked: File) => {
    setFile(picked);
    setCheck(null);
    setOutcome(null);
    setProgress(null);
    setChecking(true);
    try {
      setCheck(await checkWorkbook(picked, await loadRefData()));
    } catch (err) {
      message.error(`Could not read the file: ${serverMessage(err)}`, 8);
      setFile(null);
    } finally {
      setChecking(false);
    }
  };

  const downloadMarked = async () => {
    if (!file || !check) return;
    saveBlob(await markProblems(file, check.problems), file.name.replace(/\.xlsx$/i, '') + '-problems.xlsx');
  };

  const startImport = () => {
    if (!check) return;
    const { plan } = check;
    Modal.confirm({
      title: 'Import these records?',
      content: `${plan.forecasts.length} forecasts, ${plan.sows.length} SoWs, ${plan.pos.length} POs and ${plan.invoices.length} invoices with ${plan.receiptCount} receipts will be created. Invoices are issued as part of the import. This cannot be undone in one step.`,
      okText: 'Import',
      onOk: async () => {
        setOutcome(null);
        setProgress({ step: 'Starting', done: 0, total: 1 });
        const result = await runImport(plan, setProgress);
        setOutcome(result);
        qc.invalidateQueries();
      },
    });
  };

  const reset = () => {
    setFile(null);
    setCheck(null);
    setProgress(null);
    setOutcome(null);
  };

  const plan = check?.plan;
  const hasProblems = !!check && check.problems.length > 0;
  const currentStep = outcome ? 3 : check ? 2 : file ? 1 : 0;

  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <Title level={4} style={{ margin: 0 }}>
          <UploadOutlined /> Bulk Upload
        </Title>
        <Text type="secondary">Import past Forecasts, SoWs, POs, Invoices and Receipts from one Excel file</Text>
      </div>

      <Card style={{ marginBottom: 16 }}>
        <Steps
          size="small"
          current={currentStep}
          style={{ marginBottom: 20 }}
          items={[
            { title: 'Download template' },
            { title: 'Upload filled file' },
            { title: 'Check' },
            { title: 'Import' },
          ]}
        />
        <Paragraph style={{ fontSize: FONT_SIZE.sm }}>
          The template has a sheet each for Forecasts, SoWs, POs, Invoices and Receipts, linked by your own references
          (for example a SoW row names its Forecast Ref). The Read Me sheet explains each column, and the Reference sheet
          lists the entity, customer and site codes to use. Invoices keep their original numbers and are issued with
          their receipts.
        </Paragraph>
        <Space wrap>
          <Button icon={<DownloadOutlined />} loading={downloading} onClick={downloadTemplate}>
            Download Template
          </Button>
          <Upload
            accept=".xlsx"
            showUploadList={false}
            disabled={checking || importing}
            beforeUpload={(picked) => { void checkFile(picked); return false; }}
            fileList={[] as UploadFile[]}
          >
            <Button type="primary" icon={<FileExcelOutlined />} loading={checking} disabled={importing}>
              {file ? 'Upload Another File' : 'Upload Filled File'}
            </Button>
          </Upload>
          {file && <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>{file.name}</Text>}
        </Space>
      </Card>

      {check && plan && (
        <Card title="Check" style={{ marginBottom: 16 }}>
          <Row gutter={16} style={{ marginBottom: 16 }}>
            <Col xs={12} sm={8} md={4}><Statistic title="Forecasts" value={plan.forecasts.length} /></Col>
            <Col xs={12} sm={8} md={4}><Statistic title="SoWs" value={plan.sows.length} /></Col>
            <Col xs={12} sm={8} md={4}><Statistic title="POs" value={plan.pos.length} /></Col>
            <Col xs={12} sm={8} md={4}><Statistic title="Invoices" value={plan.invoices.length} /></Col>
            <Col xs={12} sm={8} md={4}><Statistic title="Receipts" value={plan.receiptCount} /></Col>
          </Row>

          {hasProblems ? (
            <>
              <Alert
                type="error"
                showIcon
                style={{ marginBottom: 12 }}
                message={`${check.problems.length} problem${check.problems.length === 1 ? '' : 's'} found. Nothing has been imported.`}
                description="Fix them in your file and upload it again. The counts above are the records that passed so far."
                action={<Button size="small" onClick={downloadMarked}>Download file with problems marked</Button>}
              />
              <Table
                size="small"
                rowKey={(p) => `${p.sheet}-${p.row}-${p.col}-${p.message}`}
                dataSource={check.problems}
                pagination={{ pageSize: 20, showSizeChanger: false }}
                columns={[
                  { title: 'Sheet', dataIndex: 'sheet', width: 100 },
                  { title: 'Row', dataIndex: 'row', width: 60 },
                  { title: 'Column', key: 'col', width: 170, render: (_: unknown, p) => columnName(p.sheet, p.col) },
                  { title: 'Problem', dataIndex: 'message' },
                ]}
              />
            </>
          ) : !outcome && !importing ? (
            <Alert
              type="success"
              showIcon
              message="The file passed all checks."
              description="Nothing has been created yet. Press Import to create the records."
              action={<Button type="primary" onClick={startImport}>Import</Button>}
            />
          ) : null}
        </Card>
      )}

      {progress && (
        <Card title="Import">
          {!outcome ? (
            <>
              <Progress percent={Math.round((progress.done / Math.max(progress.total, 1)) * 100)} />
              <Text type="secondary">Creating {progress.step} …</Text>
            </>
          ) : (
            <>
              {outcome.error ? (
                <Alert
                  type="error"
                  showIcon
                  style={{ marginBottom: 12 }}
                  message="The import stopped part way"
                  description={`${outcome.error}. The records listed below were created; the rest were not. Fix the problem, then upload a file with only the records not yet created.`}
                />
              ) : (
                <Alert
                  type="success"
                  showIcon
                  icon={<CheckCircleOutlined />}
                  style={{ marginBottom: 12 }}
                  message="Import complete"
                />
              )}
              <Space direction="vertical" size={4} style={{ fontSize: FONT_SIZE.sm }}>
                <Text>Forecasts: {outcome.created.forecasts.join(', ') || 'none'}</Text>
                <Text>SoWs: {outcome.created.sows.join(', ') || 'none'}</Text>
                <Text>POs: {outcome.created.pos.join(', ') || 'none'}</Text>
                <Text>Invoices: {outcome.created.invoices.join(', ') || 'none'}</Text>
              </Space>
              <div style={{ marginTop: 12 }}>
                <Button onClick={reset}>Start Again</Button>
              </div>
            </>
          )}
        </Card>
      )}
    </div>
  );
}

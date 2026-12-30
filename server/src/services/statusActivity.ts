import mongoose from 'mongoose';
import Forecast from '../models/Forecast';
import SOW from '../models/SOW';
import PO from '../models/PO';
import Invoice from '../models/Invoice';
import StatusActivity, { StatusActivityEntityType } from '../models/StatusActivity';

type StatusRecord = {
  _id: mongoose.Types.ObjectId;
  customerId?: mongoose.Types.ObjectId;
  plantId?: mongoose.Types.ObjectId;
  [key: string]: any;
};

const uniqueUpper = (values: (string | undefined | null)[]) =>
  Array.from(new Set(values.filter((value): value is string => !!value).map((value) => value.trim().toUpperCase())));

export async function recordStatusChange({
  entityType,
  entity,
  previousStatus,
  changedBy,
  source = 'user',
  remarks,
}: {
  entityType: StatusActivityEntityType;
  entity: StatusRecord;
  previousStatus?: string;
  changedBy?: mongoose.Types.ObjectId;
  source?: 'user' | 'system';
  remarks?: string;
}): Promise<void> {
  const newStatus = String(entity.status || '');
  if (!newStatus || previousStatus === newStatus) return;

  const entityId = new mongoose.Types.ObjectId(String(entity._id));
  let forecasts: StatusRecord[] = [];
  let sows: StatusRecord[] = [];
  let pos: StatusRecord[] = [];
  let invoices: StatusRecord[] = [];

  if (entityType === 'forecast') {
    forecasts = [entity];
    sows = await SOW.find({
      isActive: true,
      $or: [{ forecastId: entityId }, { _id: { $in: entity.linkedSOWIds || [] } }],
    }).select('sowId milestones forecastId customerId plantId').lean() as StatusRecord[];
    pos = sows.length
      ? await PO.find({ isActive: true, 'allocations.sowId': { $in: sows.map((sow) => sow._id) } })
        .select('poNumber allocations').lean() as StatusRecord[]
      : [];
    invoices = pos.length
      ? await Invoice.find({ isActive: true, 'lineItems.poId': { $in: pos.map((po) => po._id) } })
        .select('invoiceNumber lineItems').lean() as StatusRecord[]
      : [];
  } else if (entityType === 'sow') {
    sows = [entity];
    const forecast = entity.forecastId ? await Forecast.findById(entity.forecastId).select('forecastId').lean() : null;
    forecasts = forecast ? [forecast as StatusRecord] : [];
    pos = await PO.find({ isActive: true, 'allocations.sowId': entityId })
      .select('poNumber allocations').lean() as StatusRecord[];
    invoices = await Invoice.find({
      isActive: true,
      $or: [
        { 'lineItems.poId': { $in: pos.map((po) => po._id) } },
        { 'lineItems.milestoneAllocations.sowId': entityId },
      ],
    }).select('invoiceNumber lineItems').lean() as StatusRecord[];
  } else if (entityType === 'po') {
    pos = [entity];
    const sowIds = (entity.allocations || []).map((allocation: any) => allocation.sowId);
    sows = sowIds.length
      ? await SOW.find({ isActive: true, _id: { $in: sowIds } })
        .select('sowId milestones forecastId customerId plantId').lean() as StatusRecord[]
      : [];
    const forecastIds = uniqueUpper(sows.map((sow) => String(sow.forecastId || '')));
    forecasts = forecastIds.length
      ? await Forecast.find({ _id: { $in: forecastIds } }).select('forecastId').lean() as StatusRecord[]
      : [];
    invoices = await Invoice.find({ isActive: true, 'lineItems.poId': entityId })
      .select('invoiceNumber lineItems').lean() as StatusRecord[];
  } else {
    invoices = [entity];
    const poIds = (entity.lineItems || []).map((line: any) => line.poId);
    pos = poIds.length
      ? await PO.find({ _id: { $in: poIds } }).select('poNumber allocations').lean() as StatusRecord[]
      : [];
    const sowIds = uniqueUpper([
      ...(pos.flatMap((po) => (po.allocations || []).map((allocation: any) => String(allocation.sowId)))),
      ...(entity.lineItems || []).flatMap((line: any) =>
        (line.milestoneAllocations || []).map((allocation: any) => String(allocation.sowId))
      ),
    ]);
    sows = sowIds.length
      ? await SOW.find({ _id: { $in: sowIds } })
        .select('sowId milestones forecastId customerId plantId').lean() as StatusRecord[]
      : [];
    const forecastIds = uniqueUpper(sows.map((sow) => String(sow.forecastId || '')));
    forecasts = forecastIds.length
      ? await Forecast.find({ _id: { $in: forecastIds } }).select('forecastId').lean() as StatusRecord[]
      : [];
  }

  const directNumber = entityType === 'forecast' ? entity.forecastId
    : entityType === 'sow' ? entity.sowId
      : entityType === 'po' ? entity.poNumber
        : entity.invoiceNumber;

  const milestoneIds = uniqueUpper([
    ...(forecasts.flatMap((forecast) =>
      (forecast.revenueEntries || []).map((entry: any) => entry.milestoneId)
    )),
    ...(sows.flatMap((sow) =>
      (sow.milestones || []).flatMap((milestone: any) => [milestone.milestoneNo, milestone.forecastMilestoneId])
    )),
    ...(pos.flatMap((po) =>
      (po.allocations || []).flatMap((allocation: any) =>
        (allocation.milestoneAllocations || []).map((item: any) => String(item.sowMilestoneId))
      )
    )),
    ...(invoices.flatMap((invoice) =>
      (invoice.lineItems || []).flatMap((line: any) =>
        (line.milestoneAllocations || []).map((item: any) => String(item.sowMilestoneId))
      )
    )),
  ]);

  await StatusActivity.create({
    entityType,
    entityId,
    entityNumber: String(directNumber || entityId),
    previousStatus,
    newStatus,
    changedBy,
    changedAt: new Date(),
    customerId: entity.customerId || sows[0]?.customerId,
    plantId: entity.plantId || sows[0]?.plantId,
    forecastIds: uniqueUpper(forecasts.map((forecast) => forecast.forecastId)),
    sowIds: uniqueUpper(sows.map((sow) => sow.sowId)),
    milestoneIds,
    poNumbers: uniqueUpper(pos.map((po) => po.poNumber)),
    invoiceNumbers: uniqueUpper(invoices.map((invoice) => invoice.invoiceNumber)),
    source,
    remarks,
  });
}

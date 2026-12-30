import mongoose, { Document, Schema } from 'mongoose';

export type StatusActivityEntityType = 'forecast' | 'sow' | 'po' | 'invoice' | 'expenditure';

export interface IStatusActivity extends Document {
  entityType: StatusActivityEntityType;
  entityId: mongoose.Types.ObjectId;
  entityNumber: string;
  previousStatus?: string;
  newStatus: string;
  changedBy?: mongoose.Types.ObjectId;
  changedAt: Date;
  customerId?: mongoose.Types.ObjectId;
  plantId?: mongoose.Types.ObjectId;
  forecastIds: string[];
  sowIds: string[];
  milestoneIds: string[];
  poNumbers: string[];
  invoiceNumbers: string[];
  source: 'user' | 'system';
  remarks?: string;
}

const StatusActivitySchema = new Schema<IStatusActivity>({
  entityType: {
    type: String,
    enum: ['forecast', 'sow', 'po', 'invoice', 'expenditure'],
    required: true,
    index: true,
  },
  entityId: { type: Schema.Types.ObjectId, required: true, index: true },
  entityNumber: { type: String, required: true, index: true },
  previousStatus: { type: String },
  newStatus: { type: String, required: true },
  changedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  changedAt: { type: Date, required: true, default: Date.now },
  customerId: { type: Schema.Types.ObjectId, ref: 'Customer', index: true },
  plantId: { type: Schema.Types.ObjectId, ref: 'CustomerPlant', index: true },
  forecastIds: [{ type: String, uppercase: true }],
  sowIds: [{ type: String, uppercase: true }],
  milestoneIds: [{ type: String, uppercase: true }],
  poNumbers: [{ type: String, uppercase: true }],
  invoiceNumbers: [{ type: String, uppercase: true }],
  source: { type: String, enum: ['user', 'system'], required: true, default: 'user' },
  remarks: { type: String, trim: true },
});

StatusActivitySchema.index({ changedAt: -1 });
StatusActivitySchema.index({ entityType: 1, entityId: 1, changedAt: -1 });
StatusActivitySchema.index({ forecastIds: 1, changedAt: -1 });
StatusActivitySchema.index({ sowIds: 1, changedAt: -1 });
StatusActivitySchema.index({ milestoneIds: 1, changedAt: -1 });
StatusActivitySchema.index({ poNumbers: 1, changedAt: -1 });
StatusActivitySchema.index({ invoiceNumbers: 1, changedAt: -1 });

export default mongoose.model<IStatusActivity>('StatusActivity', StatusActivitySchema);

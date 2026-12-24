import mongoose, { Document, Schema } from 'mongoose';

export type SOWStatus =
  | 'draft'
  | 'submitted'
  | 'signed'      // set manually, or automatically once a PO covers the SOW
  | 'cancelled';

export interface ISOWDocument {
  originalName: string;
  storedName: string;
  filePath: string;
  fileSize: number;
  mimeType: string;
  version: number;
  isActive: boolean;
  uploadedBy: mongoose.Types.ObjectId;
  uploadedAt: Date;
  remarks?: string;
}

export interface ISOWVersion {
  versionNumber: number;
  description?: string;
  documentId?: string;    // Reference to document in documents array
  effectiveDate?: Date;
  uploadedBy: mongoose.Types.ObjectId;
  uploadedAt: Date;
  remarks?: string;
}

export interface ISOWMilestone {
  _id?: mongoose.Types.ObjectId;
  milestoneNo?: string;
  forecastMilestoneId?: string;
  description: string;
  amount: number;
  recognitionDate?: Date;
  realizationDate?: Date;
  fy?: string;
  quarter?: 'q1' | 'q2' | 'q3' | 'q4';
  deliveryDate?: Date;
}

export interface ISOW extends Document {
  sowId: string;           // Human-readable ID e.g. SOW-2025-001
  entityId?: mongoose.Types.ObjectId;  // Selling entity
  customerId: mongoose.Types.ObjectId;
  plantId?: mongoose.Types.ObjectId;    // Which plant this SOW is for
  forecastId?: mongoose.Types.ObjectId;
  title: string;
  description?: string;
  scope?: string;
  deliverables?: string;
  sowDate?: Date;
  startDate?: Date;
  endDate?: Date;
  totalValue?: number;
  signedValue: number;     // Sum of PO allocations to this SOW (PO-confirmed amount)
  currency?: string;
  milestones: ISOWMilestone[];
  milestoneSeries?: string;
  nextMilestoneSequence?: number;
  currentVersion: number;
  status: SOWStatus;
  ownerId: mongoose.Types.ObjectId;
  documents: ISOWDocument[];
  versions: ISOWVersion[];
  linkedPOIds: mongoose.Types.ObjectId[];
  notes?: string;

  closedAt?: Date;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const SOWMilestoneSchema = new Schema<ISOWMilestone>(
  {
    milestoneNo: { type: String, trim: true },
    forecastMilestoneId: { type: String, trim: true },
    description: { type: String, required: true },
    amount: { type: Number, required: true, min: 0 },
    recognitionDate: { type: Date },
    realizationDate: { type: Date },
    fy: { type: String },
    quarter: { type: String, enum: ['q1', 'q2', 'q3', 'q4'] },
    deliveryDate: { type: Date },
  },
  { _id: true }
);

const SOWDocumentSchema = new Schema<ISOWDocument>(
  {
    originalName: { type: String, required: true },
    storedName: { type: String, required: true },
    filePath: { type: String, required: true },
    fileSize: { type: Number },
    mimeType: { type: String },
    version: { type: Number, default: 1 },
    isActive: { type: Boolean, default: true },
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    uploadedAt: { type: Date, default: Date.now },
    remarks: { type: String },
  },
  { _id: true }
);

const SOWVersionSchema = new Schema<ISOWVersion>(
  {
    versionNumber: { type: Number, required: true },
    description: { type: String },
    documentId: { type: String },
    effectiveDate: { type: Date },
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    uploadedAt: { type: Date, default: Date.now },
    remarks: { type: String },
  },
  { _id: false }
);

const SOWSchema = new Schema<ISOW>(
  {
    sowId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    entityId: {
      type: Schema.Types.ObjectId,
      ref: 'Entity',
    },
    customerId: {
      type: Schema.Types.ObjectId,
      ref: 'Customer',
      required: true,
    },
    plantId: {
      type: Schema.Types.ObjectId,
      ref: 'CustomerPlant',
    },
    forecastId: {
      type: Schema.Types.ObjectId,
      ref: 'Forecast',
    },
    title: {
      type: String,
      required: [true, 'SOW title is required'],
      trim: true,
    },
    description: { type: String },
    scope: { type: String },
    deliverables: { type: String },
    sowDate: { type: Date },
    startDate: { type: Date },
    endDate: { type: Date },
    totalValue: { type: Number, min: 0 },
    signedValue: { type: Number, default: 0, min: 0 },
    currency: {
      type: String,
      enum: ['USD', 'INR', 'EUR', 'GBP', 'SGD', 'AED'],
    },
    currentVersion: { type: Number, default: 1 },
    milestoneSeries: { type: String },
    nextMilestoneSequence: { type: Number, default: 1, min: 1 },
    status: {
      type: String,
      // The last five are old statuses still stored on SOWs that have not been converted
      // (scripts/migrate-sow-status.ts). They must stay valid or those SOWs cannot be
      // saved at all; the API does not accept them as new values.
      enum: [
        'draft', 'submitted', 'signed', 'cancelled',
        'linked', 'partially_accepted', 'accepted', 'closed', 'archived',
      ],
      default: 'draft',
    },
    ownerId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    milestones: [SOWMilestoneSchema],
    documents: [SOWDocumentSchema],
    versions: [SOWVersionSchema],
    linkedPOIds: [{ type: Schema.Types.ObjectId, ref: 'PO' }],
    notes: { type: String },

    closedAt: { type: Date },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

SOWSchema.index({ customerId: 1, status: 1 });
SOWSchema.index({ customerId: 1, plantId: 1 });
SOWSchema.index({ ownerId: 1 });
SOWSchema.index({ sowId: 1 });

export default mongoose.model<ISOW>('SOW', SOWSchema);

import mongoose, { Document, Schema } from 'mongoose';

export type ForecastStatus =
  | 'forecast_projected'
  | 'fc_partial_projected_signed'
  | 'forecast_signed'
  | 'forecast_cancelled';
export type Currency = 'USD' | 'INR' | 'EUR' | 'GBP' | 'SGD' | 'AED';

export interface IQuarterDistribution {
  q1: number;
  q2: number;
  q3: number;
  q4: number;
}

export interface IForecastDistribution {
  fy: string;            // e.g. "FY24-25"
  q1: number;
  q2: number;
  q3: number;
  q4: number;
  total: number;
}

export interface IForecastRevenueEntry {
  milestoneId?: string;
  recognitionDate: Date;
  realizationDate: Date;
  fy: string;
  quarter: 'q1' | 'q2' | 'q3' | 'q4';
  amount: number;
}

export interface IForecastHistory {
  action: string;
  changedBy: mongoose.Types.ObjectId;
  changedAt: Date;
  previousValue?: number;
  newValue?: number;
  remarks?: string;
}

export interface IForecast extends Document {
  forecastId: string;           // Human-readable ID e.g. FCST-2025-001
  entityId?: mongoose.Types.ObjectId; // Selling entity (our company entity)
  customerId: mongoose.Types.ObjectId;
  plantId: mongoose.Types.ObjectId;  // Site / plant this forecast is for
  title?: string;               // Required by the API; absent on forecasts created before it existed
  description: string;
  forecastDate?: Date;          // Required by the API; absent on older forecasts
  fy: string;                   // FY of forecastDate, e.g. "FY25-26" (older undated forecasts keep their chosen FY)
  totalValue: number;
  currency: Currency;
  status: ForecastStatus;
  ownerId: mongoose.Types.ObjectId;
  distributions: IForecastDistribution[];
  revenueEntries?: IForecastRevenueEntry[];
  milestoneSeries?: string;
  nextMilestoneSequence?: number;
  projection?: number;          // User-entered top-level projection value
  signedValue: number;          // Portion commercially confirmed
  projectedValue: number;       // Remaining unconfirmed
  linkedSOWIds: mongoose.Types.ObjectId[];
  linkedPOIds: mongoose.Types.ObjectId[];
  notes?: string;
  history: IForecastHistory[];
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const ForecastDistributionSchema = new Schema<IForecastDistribution>(
  {
    fy: { type: String, required: true },
    q1: { type: Number, default: 0, min: 0 },
    q2: { type: Number, default: 0, min: 0 },
    q3: { type: Number, default: 0, min: 0 },
    q4: { type: Number, default: 0, min: 0 },
    total: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const ForecastRevenueEntrySchema = new Schema<IForecastRevenueEntry>(
  {
    milestoneId: { type: String, trim: true },
    recognitionDate: { type: Date, required: true },
    realizationDate: { type: Date, required: true },
    fy: { type: String, required: true },
    quarter: { type: String, enum: ['q1', 'q2', 'q3', 'q4'], required: true },
    amount: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const ForecastHistorySchema = new Schema<IForecastHistory>(
  {
    action: { type: String, required: true },
    changedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    changedAt: { type: Date, default: Date.now },
    previousValue: { type: Number },
    newValue: { type: Number },
    remarks: { type: String },
  },
  { _id: false }
);

const ForecastSchema = new Schema<IForecast>(
  {
    forecastId: {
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
      required: true,
    },
    // Not schema-required: older forecasts have no title and must stay saveable.
    title: { type: String, trim: true },
    description: {
      type: String,
      required: [true, 'Forecast description is required'],
    },
    // Not schema-required, for the same reason as title.
    forecastDate: { type: Date },
    fy: {
      type: String,
      required: [true, 'Financial year is required'],
    },
    totalValue: {
      type: Number,
      required: true,
      min: 0,
    },
    currency: {
      type: String,
      enum: ['USD', 'INR', 'EUR', 'GBP', 'SGD', 'AED'],
      required: true,
    },
    status: {
      type: String,
      enum: ['forecast_projected', 'fc_partial_projected_signed', 'forecast_signed', 'forecast_cancelled'],
      default: 'forecast_projected',
    },
    ownerId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    distributions: [ForecastDistributionSchema],
    revenueEntries: { type: [ForecastRevenueEntrySchema], default: undefined },
    milestoneSeries: { type: String },
    nextMilestoneSequence: { type: Number, default: 1, min: 1 },
    projection: { type: Number, min: 0 },
    signedValue: { type: Number, default: 0, min: 0 },
    projectedValue: { type: Number, default: 0, min: 0 },
    linkedSOWIds: [{ type: Schema.Types.ObjectId, ref: 'SOW' }],
    linkedPOIds: [{ type: Schema.Types.ObjectId, ref: 'PO' }],
    notes: { type: String },
    history: [ForecastHistorySchema],
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

ForecastSchema.index({ customerId: 1, fy: 1 });
ForecastSchema.index({ plantId: 1, fy: 1 });
ForecastSchema.index({ status: 1 });
ForecastSchema.index({ ownerId: 1 });

export default mongoose.model<IForecast>('Forecast', ForecastSchema);

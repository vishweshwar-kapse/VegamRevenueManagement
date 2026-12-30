import mongoose, { Document, Schema } from 'mongoose';

/**
 * A month's opening cash balance, entered by hand on the Cashflow & Runway screen.
 * Months without one open with the previous month's closing balance (computed on
 * the screen, never stored).
 */
export interface IOpeningBalance extends Document {
  month: number;      // 1-12
  year: number;       // e.g. 2026
  currency: string;   // currency the amount was entered in
  amount: number;     // may be negative
  recordedBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const OpeningBalanceSchema = new Schema<IOpeningBalance>(
  {
    month: { type: Number, required: true, min: 1, max: 12 },
    year: { type: Number, required: true },
    currency: {
      type: String,
      enum: ['USD', 'INR', 'EUR', 'GBP', 'SGD', 'AED'],
      required: true,
    },
    amount: { type: Number, required: true },
    recordedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

OpeningBalanceSchema.index({ month: 1, year: 1 }, { unique: true });

export default mongoose.model<IOpeningBalance>('OpeningBalance', OpeningBalanceSchema);

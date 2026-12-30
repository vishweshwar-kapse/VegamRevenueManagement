import mongoose, { Document, Schema } from 'mongoose';

export type AlertTrackingStatus = 'open' | 'in_progress' | 'closed';

export interface IAlertComment {
  text: string;
  by?: mongoose.Types.ObjectId;
  at: Date;
}

/**
 * Status and comments users keep against a dashboard Action Required alert. Alerts are
 * worked out on each load, so they are matched by a stable key (e.g. "overdue-invoices").
 * `items` are the records the alert covered when its status was last set: a Closed
 * alert opens again when a record it did not cover comes up.
 */
export interface IAlertTracking extends Document {
  key: string;
  status: AlertTrackingStatus;
  items: string[];
  comments: IAlertComment[];
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const AlertCommentSchema = new Schema<IAlertComment>({
  text: { type: String, required: true, trim: true, maxlength: 2000 },
  by: { type: Schema.Types.ObjectId, ref: 'User' },
  at: { type: Date, required: true, default: Date.now },
}, { _id: true });

const AlertTrackingSchema = new Schema<IAlertTracking>({
  key: { type: String, required: true, unique: true, trim: true },
  status: { type: String, enum: ['open', 'in_progress', 'closed'], required: true, default: 'open' },
  items: { type: [String], default: [] },
  comments: { type: [AlertCommentSchema], default: [] },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

export default mongoose.model<IAlertTracking>('AlertTracking', AlertTrackingSchema);

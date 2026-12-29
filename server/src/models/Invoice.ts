import mongoose, { Document, Schema } from 'mongoose';
import { overdueState, receiptsOf } from '../services/receipts';

export type InvoiceStatus = 'draft' | 'issued' | 'partial' | 'paid' | 'cancelled' | 'overdue';
export type Currency = 'USD' | 'INR' | 'EUR' | 'GBP' | 'SGD' | 'AED';

export interface IInvoiceRequest {
  requestedBy: mongoose.Types.ObjectId;
  requestedAt: Date;
  requestedAmount: number;
  description: string;
  remarks?: string;
}

/** One amount received against an invoice milestone. */
export interface IInvoiceReceipt {
  amount: number;
  date: Date;
  note?: string;
}

/**
 * The invoice's billed PO and the amount being invoiced against it.
 */
export interface IInvoiceLineItem {
  poId: mongoose.Types.ObjectId;
  poNumber: string;       // Snapshot of the customer PO number at invoice time
  description: string;    // What is being billed for this PO
  amount: number;         // Amount invoiced against this PO
  receivedAmount: number; // Amount received against this invoice line
  milestoneAllocations?: {
    sowId: mongoose.Types.ObjectId;
    sowMilestoneId: mongoose.Types.ObjectId;
    amount: number;
    receivedAmount?: number; // Total of receipts; absent on invoices saved before per-milestone receipts
    receivedDate?: Date;     // Latest receipt's date
    receipts?: IInvoiceReceipt[]; // Each amount received, on its own date
  }[];
}

export interface IInvoice extends Document {
  invoiceNumber: string;        // System-generated unique number
  customerId: mongoose.Types.ObjectId;
  plantId?: mongoose.Types.ObjectId;    // Which plant this invoice is billed to
  lineItems: IInvoiceLineItem[];        // One billed PO; array retained for legacy invoice compatibility
  poIds: mongoose.Types.ObjectId[];     // Flattened PO references (for filtering)
  sowId?: mongoose.Types.ObjectId;
  invoiceDate: Date;
  payByDate: Date;
  invoiceValue: number;
  currency: Currency;
  status: InvoiceStatus;
  description?: string;         // Optional summary; line items carry per-PO descriptions
  milestoneDescription?: string;
  taxAmount?: number;
  taxDescription?: string;      // e.g. "NA", "GST 18%"
  totalAmount: number;          // invoiceValue + taxAmount

  // Request details (from AM/PM)
  request: IInvoiceRequest;

  // Finance operations
  issuedBy?: mongoose.Types.ObjectId;
  issuedAt?: Date;
  pdfPath?: string;             // Path to generated invoice PDF
  emailSentAt?: Date;
  emailRecipients?: string[];

  // Realization tracking (summary — details in Payment model)
  realizedAmount: number;
  outstandingAmount: number;

  // Overdue tracking
  overdueDays: number;

  // Cancellation
  cancelledBy?: mongoose.Types.ObjectId;
  cancelledAt?: Date;
  cancellationRemarks?: string;

  notes?: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const InvoiceRequestSchema = new Schema<IInvoiceRequest>(
  {
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    requestedAt: { type: Date, default: Date.now },
    requestedAmount: { type: Number, required: true, min: 0 },
    description: { type: String, required: true },
    remarks: { type: String },
  },
  { _id: false }
);

const InvoiceReceiptSchema = new Schema<IInvoiceReceipt>(
  {
    amount: { type: Number, required: true, min: 0 },
    date: { type: Date, required: true },
    note: { type: String, maxlength: 200 },
  },
  { _id: false }
);

const InvoiceLineItemSchema = new Schema<IInvoiceLineItem>(
  {
    poId: { type: Schema.Types.ObjectId, ref: 'PO', required: true },
    poNumber: { type: String, required: true },
    description: { type: String, required: true },
    amount: { type: Number, required: true, min: 0 },
    receivedAmount: { type: Number, default: 0, min: 0 },
    milestoneAllocations: [{
      sowId: { type: Schema.Types.ObjectId, ref: 'SOW', required: true },
      sowMilestoneId: { type: Schema.Types.ObjectId, required: true },
      amount: { type: Number, required: true, min: 0 },
      receivedAmount: { type: Number, min: 0 },
      receivedDate: { type: Date },
      receipts: { type: [InvoiceReceiptSchema], default: undefined },
    }],
  },
  { _id: false }
);

const InvoiceSchema = new Schema<IInvoice>(
  {
    invoiceNumber: {
      type: String,
      required: true,
      unique: true,
      trim: true,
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
    lineItems: {
      type: [InvoiceLineItemSchema],
      validate: {
        validator: (v: IInvoiceLineItem[]) => Array.isArray(v) && v.length > 0,
        message: 'An invoice must bill at least one PO',
      },
    },
    poIds: [{ type: Schema.Types.ObjectId, ref: 'PO' }],
    sowId: {
      type: Schema.Types.ObjectId,
      ref: 'SOW',
    },
    invoiceDate: {
      type: Date,
      required: [true, 'Invoice date is required'],
    },
    payByDate: {
      type: Date,
      required: [true, 'Pay-by date is required'],
    },
    invoiceValue: {
      type: Number,
      required: [true, 'Invoice value is required'],
      min: 0,
    },
    currency: {
      type: String,
      enum: ['USD', 'INR', 'EUR', 'GBP', 'SGD', 'AED'],
      required: true,
    },
    status: {
      type: String,
      enum: ['draft', 'issued', 'partial', 'paid', 'cancelled', 'overdue'],
      default: 'draft',
    },
    description: { type: String },
    milestoneDescription: { type: String },
    taxAmount: { type: Number, default: 0, min: 0 },
    taxDescription: { type: String, default: 'NA' },
    totalAmount: { type: Number, min: 0 },

    request: { type: InvoiceRequestSchema, required: true },

    issuedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    issuedAt: { type: Date },
    pdfPath: { type: String },
    emailSentAt: { type: Date },
    emailRecipients: [{ type: String }],

    realizedAmount: { type: Number, default: 0, min: 0 },
    outstandingAmount: { type: Number, default: 0 },

    overdueDays: { type: Number, default: 0 },

    cancelledBy: { type: Schema.Types.ObjectId, ref: 'User' },
    cancelledAt: { type: Date },
    cancellationRemarks: { type: String },

    notes: { type: String },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// Compute totalAmount and outstandingAmount before save
InvoiceSchema.pre('save', function (next) {
  // Receipts are the source of each milestone's received total and latest date.
  // Older milestones with one dated total get it as their first receipt.
  for (const line of this.lineItems) {
    const allocations = line.milestoneAllocations || [];
    for (const allocation of allocations) {
      if (allocation.receipts?.length) {
        const receipts = receiptsOf(allocation);
        allocation.receivedAmount = Math.round(receipts.reduce((sum, r) => sum + r.amount, 0) * 100) / 100;
        allocation.receivedDate = receipts.reduce<Date | undefined>(
          (latest, r) => (r.date && (!latest || r.date > latest) ? r.date : latest), undefined);
      } else if ((allocation.receivedAmount || 0) > 0 && allocation.receivedDate) {
        allocation.receipts = [{ amount: allocation.receivedAmount!, date: allocation.receivedDate }];
      }
    }
    if (allocations.some((allocation) => allocation.receivedAmount !== undefined)) {
      line.receivedAmount = Math.min(
        Math.round(allocations.reduce((sum, a) => sum + (a.receivedAmount || 0), 0) * 100) / 100,
        line.amount,
      );
    }
  }

  this.totalAmount = this.invoiceValue + (this.taxAmount || 0);
  this.realizedAmount = this.lineItems.reduce(
    (sum, line) => sum + Number(line.receivedAmount || 0),
    0,
  );
  // Receipts are captured per milestone, excluding tax, so a fully received
  // invoice is settled even though realizedAmount does not include the tax.
  this.outstandingAmount = this.status === 'paid' ? 0 : this.totalAmount - this.realizedAmount;
  if (this.status === 'paid') this.overdueDays = 0;

  // Overdue: past the pay-by date with something still to receive. A partly paid
  // invoice keeps its Partially Paid status; the list shows it as overdue too
  // (see overdueState, which the routes also apply when reading).
  const { isOverdue, overdueDays } = overdueState(this);
  this.overdueDays = overdueDays;
  if (this.status === 'issued' && isOverdue) this.status = 'overdue';
  if (this.status === 'overdue' && !isOverdue) this.status = 'issued';

  next();
});

InvoiceSchema.index({ customerId: 1, status: 1 });
InvoiceSchema.index({ poId: 1 });
InvoiceSchema.index({ invoiceDate: -1 });
InvoiceSchema.index({ payByDate: 1 });
InvoiceSchema.index({ status: 1, payByDate: 1 }); // for overdue queries

export default mongoose.model<IInvoice>('Invoice', InvoiceSchema);

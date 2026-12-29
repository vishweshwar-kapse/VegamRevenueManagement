import { Router, Response, NextFunction } from 'express';
import { body, query, validationResult } from 'express-validator';
import Expense from '../models/Expense';
import OpeningBalance from '../models/OpeningBalance';
import { protect, authorize, AuthRequest } from '../middleware/auth';
import { createCurrencyConverter } from '../services/currencyConversion';
import StatusActivity from '../models/StatusActivity';
import mongoose from 'mongoose';

const money = (currency: string, amount: number) =>
  `${currency} ${amount.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

/** Logs a change to a month's expenditure in the Activity Log (old total → new total). */
async function recordExpenditureActivity(
  expense: { _id: unknown; month: number; year: number; currency: string; totalAmount: number },
  previous: { currency?: string; total: number },
  changedBy: mongoose.Types.ObjectId | undefined,
  remarks: string,
): Promise<void> {
  const label = new Date(Date.UTC(expense.year, expense.month - 1, 1))
    .toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  try {
    await StatusActivity.create({
      entityType: 'expenditure',
      entityId: expense._id,
      entityNumber: label,
      previousStatus: previous.total > 0.005 ? money(previous.currency || expense.currency, previous.total) : 'None',
      newStatus: money(expense.currency, expense.totalAmount),
      changedBy,
      changedAt: new Date(),
      source: 'user',
      remarks,
    });
  } catch (error) {
    // The change is saved; a failed log entry must not undo it.
    console.error('Failed to log expenditure activity', error);
  }
}

const monthKey = (year: number, month: number) => `${year}-${String(month).padStart(2, '0')}`;

const router = Router();
router.use(protect, authorize('finance_admin', 'management'));

router.get(
  '/',
  [
    query('startYear').isInt({ min: 2000, max: 2100 }),
    query('endYear').isInt({ min: 2001, max: 2101 }),
    query('displayCurrency').optional().isString(),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }

      const startYear = Number(req.query.startYear);
      const endYear = Number(req.query.endYear);
      if (endYear !== startYear + 1) {
        res.status(400).json({ success: false, message: 'Expense year range must span one fiscal year' });
        return;
      }

      const expenses = await Expense.find({
        isActive: true,
        $or: [
          { year: startYear, month: { $gte: 4 } },
          { year: endYear, month: { $lte: 3 } },
        ],
      })
        .sort({ year: 1, month: 1 })
        .populate([
          { path: 'recordedBy', select: 'name' },
          { path: 'lineItems.recordedBy', select: 'name' },
        ]);

      // With a display currency, each month also carries its total in that currency.
      if (req.query.displayCurrency) {
        const fx = await createCurrencyConverter(String(req.query.displayCurrency));
        const data = expenses.map((expense) => ({
          ...expense.toObject(),
          displayCurrency: fx.target,
          displayAmount: Math.round(fx.convert(expense.totalAmount, expense.currency, monthKey(expense.year, expense.month)) * 100) / 100,
        }));
        res.json({ success: true, data, displayCurrency: fx.target, conversion: fx.report() });
        return;
      }
      res.json({ success: true, data: expenses });
    } catch (error) {
      next(error);
    }
  },
);

/**
 * Total expenditure for a rolling window of months, whatever the financial year:
 *   past: the N months ending with the current month;
 *   next: the N months starting with the current month.
 * Each month is converted to the display currency at that month's rate.
 */
router.get(
  '/window',
  [
    query('direction').isIn(['past', 'next']),
    query('months').isInt({ min: 1, max: 36 }),
    query('displayCurrency').optional().isString(),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }

      const direction = req.query.direction as 'past' | 'next';
      const count = Number(req.query.months);
      const now = new Date();
      // Months counted from year 0, so stepping across year ends is plain arithmetic.
      const current = now.getFullYear() * 12 + now.getMonth();
      const first = direction === 'past' ? current - (count - 1) : current;
      const months = Array.from({ length: count }, (_, i) => {
        const index = first + i;
        return { year: Math.floor(index / 12), month: (index % 12) + 1 };
      });

      const expenses = await Expense.find({
        isActive: true,
        $or: months.map(({ year, month }) => ({ year, month })),
      }).lean();
      const byKey = new Map(expenses.map((expense) => [monthKey(expense.year, expense.month), expense]));

      const fx = await createCurrencyConverter(req.query.displayCurrency as string | undefined);
      const data = months.map(({ year, month }) => {
        const key = monthKey(year, month);
        const expense = byKey.get(key);
        const amount = expense ? fx.convert(expense.totalAmount, expense.currency, key) : 0;
        return { key, amount: Math.round(amount * 100) / 100, recorded: !!expense };
      });
      const total = Math.round(data.reduce((sum, item) => sum + item.amount, 0) * 100) / 100;

      res.json({
        success: true,
        data: {
          direction,
          months: data,
          total,
          recordedMonths: data.filter((item) => item.recorded).length,
          currency: fx.target,
          conversion: fx.report(),
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

router.put(
  '/monthly',
  [
    body('month').isInt({ min: 1, max: 12 }),
    body('year').isInt({ min: 2000, max: 2100 }),
    body('currency').isIn(['USD', 'INR', 'EUR', 'GBP', 'SGD', 'AED']),
    body('amount').isFloat({ min: 0 }),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }

      const month = Number(req.body.month);
      const year = Number(req.body.year);
      const amount = Number(req.body.amount);
      let expense = await Expense.findOne({ month, year });
      if (!expense) {
        expense = new Expense({ month, year });
      }
      const previous = { currency: expense.currency, total: expense.isActive === false ? 0 : expense.totalAmount || 0 };

      expense.currency = req.body.currency;
      expense.lineItems = [{
        category: 'other',
        description: 'Monthly aggregate expenses',
        amount,
      }];
      expense.totalAmount = amount;
      expense.isBudgeted = true;
      expense.recordedBy = req.user!._id;
      expense.isActive = true;
      await expense.save();
      await recordExpenditureActivity(expense, previous, req.user?._id, 'Monthly total set');

      res.json({ success: true, data: expense });
    } catch (error) {
      next(error);
    }
  },
);

// Add to or reduce a month's expenditure. Each change is kept as its own entry
// (reductions negative), so the month shows how its total was built up.
router.post(
  '/adjust',
  [
    body('month').isInt({ min: 1, max: 12 }),
    body('year').isInt({ min: 2000, max: 2100 }),
    body('currency').isIn(['USD', 'INR', 'EUR', 'GBP', 'SGD', 'AED']),
    body('amount').isFloat({ gt: 0 }).withMessage('Amount must be more than zero'),
    body('action').isIn(['add', 'reduce']),
    body('note').optional({ values: 'falsy' }).isString().isLength({ max: 200 }),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, message: errors.array()[0].msg, errors: errors.array() });
        return;
      }

      const month = Number(req.body.month);
      const year = Number(req.body.year);
      const amount = Math.round(Number(req.body.amount) * 100) / 100;
      const reduce = req.body.action === 'reduce';
      const note = String(req.body.note || '').trim();

      let expense = await Expense.findOne({ month, year });
      if (!expense) expense = new Expense({ month, year, lineItems: [] });
      if (!expense.isActive) expense.lineItems = [];
      const currentTotal = expense.lineItems.reduce((sum, item) => sum + item.amount, 0);
      const previous = { currency: expense.currency, total: currentTotal };

      // A month keeps its total in one currency. An amount entered in another
      // currency is converted into it at that month's rate; a month at zero
      // simply takes the entered currency.
      const enteredCurrency = String(req.body.currency);
      const monthCurrency = currentTotal > 0.005 ? expense.currency : enteredCurrency;
      let converted = amount;
      let rate: number | undefined;
      if (enteredCurrency !== monthCurrency) {
        const fx = await createCurrencyConverter(monthCurrency);
        if (fx.target !== monthCurrency) {
          res.status(400).json({ success: false, message: `${monthCurrency} is not set up on the Currency Rates page.` });
          return;
        }
        converted = Math.round(fx.convert(amount, enteredCurrency, monthKey(year, month)) * 100) / 100;
        if (converted <= 0) {
          res.status(400).json({
            success: false,
            message: `No ${enteredCurrency} → ${monthCurrency} rate is available. Add it on the Currency Rates page.`,
          });
          return;
        }
        rate = converted / amount;
      }

      if (reduce && converted > currentTotal + 0.005) {
        res.status(400).json({
          success: false,
          message: `Cannot reduce by more than the month's expenditure (${monthCurrency} ${currentTotal.toLocaleString()}).`,
        });
        return;
      }

      expense.currency = monthCurrency;
      expense.lineItems.push({
        category: 'other',
        description: note || (reduce ? 'Reduced' : 'Added'),
        amount: reduce ? -converted : converted,
        recordedBy: req.user!._id,
        recordedAt: new Date(),
        ...(rate !== undefined ? { enteredAmount: reduce ? -amount : amount, enteredCurrency, rate } : {}),
      });
      expense.isBudgeted = true;
      expense.recordedBy = req.user!._id;
      expense.isActive = true;
      await expense.save();

      const entered = money(enteredCurrency, amount);
      const detail = rate !== undefined ? `${entered} (${money(monthCurrency, converted)})` : entered;
      await recordExpenditureActivity(
        expense, previous, req.user?._id,
        `${reduce ? 'Reduced' : 'Added'} ${detail}${note ? ` — ${note}` : ''}`,
      );

      res.json({ success: true, data: expense });
    } catch (error) {
      next(error);
    }
  },
);

// ─── Opening balances (Cashflow & Runway) ────────────────────────────────────────

const fiscalYearQuery = [
  query('startYear').isInt({ min: 2000, max: 2100 }),
  query('endYear').isInt({ min: 2001, max: 2101 }),
];

router.get(
  '/opening-balances',
  fiscalYearQuery,
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }
      const startYear = Number(req.query.startYear);
      const endYear = Number(req.query.endYear);
      if (endYear !== startYear + 1) {
        res.status(400).json({ success: false, message: 'Year range must span one fiscal year' });
        return;
      }
      const balances = await OpeningBalance.find({
        $or: [
          { year: startYear, month: { $gte: 4 } },
          { year: endYear, month: { $lte: 3 } },
        ],
      }).sort({ year: 1, month: 1 });
      res.json({ success: true, data: balances });
    } catch (error) {
      next(error);
    }
  },
);

router.put(
  '/opening-balances',
  [
    body('month').isInt({ min: 1, max: 12 }),
    body('year').isInt({ min: 2000, max: 2100 }),
    body('currency').isIn(['USD', 'INR', 'EUR', 'GBP', 'SGD', 'AED']),
    body('amount').isFloat().withMessage('Opening balance must be a number'),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }
      const balance = await OpeningBalance.findOneAndUpdate(
        { month: Number(req.body.month), year: Number(req.body.year) },
        {
          currency: req.body.currency,
          amount: Number(req.body.amount),
          recordedBy: req.user!._id,
        },
        { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
      );
      res.json({ success: true, data: balance });
    } catch (error) {
      next(error);
    }
  },
);

// Removing a month's entry makes it open with the previous month's closing balance again.
router.delete(
  '/opening-balances',
  [
    query('month').isInt({ min: 1, max: 12 }),
    query('year').isInt({ min: 2000, max: 2100 }),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }
      await OpeningBalance.deleteOne({ month: Number(req.query.month), year: Number(req.query.year) });
      res.json({ success: true, data: null });
    } catch (error) {
      next(error);
    }
  },
);

export default router;

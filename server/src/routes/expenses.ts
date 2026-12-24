import { Router, Response, NextFunction } from 'express';
import { body, query, validationResult } from 'express-validator';
import Expense from '../models/Expense';
import OpeningBalance from '../models/OpeningBalance';
import { protect, authorize, AuthRequest } from '../middleware/auth';

const router = Router();
router.use(protect, authorize('finance_admin', 'management'));

router.get(
  '/',
  [
    query('startYear').isInt({ min: 2000, max: 2100 }),
    query('endYear').isInt({ min: 2001, max: 2101 }),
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
      }).sort({ year: 1, month: 1 });
      res.json({ success: true, data: expenses });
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

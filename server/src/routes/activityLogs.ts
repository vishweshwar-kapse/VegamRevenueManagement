import { Router, Response, NextFunction } from 'express';
import { query, validationResult } from 'express-validator';
import StatusActivity from '../models/StatusActivity';
import User, { FORECAST_ROLES } from '../models/User';
import { protect, authorize, AuthRequest } from '../middleware/auth';

const router = Router();
router.use(protect);

router.get(
  '/',
  authorize(...FORECAST_ROLES, 'management', 'read_only_pm'),
  [
    query('entityType').optional().isIn(['forecast', 'sow', 'po', 'invoice', 'expenditure']),
    query('entityId').optional().isMongoId(),
    query('forecastId').optional().isString().trim().isLength({ max: 80 }),
    query('sowId').optional().isString().trim().isLength({ max: 80 }),
    query('milestone').optional().isString().trim().isLength({ max: 120 }),
    query('poNumber').optional().isString().trim().isLength({ max: 80 }),
    query('invoiceNumber').optional().isString().trim().isLength({ max: 80 }),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }

      const {
        entityType,
        entityId,
        forecastId,
        sowId,
        milestone,
        poNumber,
        invoiceNumber,
        page = 1,
        limit = 25,
      } = req.query;
      const filter: Record<string, unknown> = {};
      if (entityType) filter.entityType = entityType;
      if (entityId) filter.entityId = entityId;
      if (forecastId) filter.forecastIds = String(forecastId).trim().toUpperCase();
      if (sowId) filter.sowIds = String(sowId).trim().toUpperCase();
      if (milestone) filter.milestoneIds = String(milestone).trim().toUpperCase();
      if (poNumber) filter.poNumbers = String(poNumber).trim().toUpperCase();
      if (invoiceNumber) filter.invoiceNumbers = String(invoiceNumber).trim().toUpperCase();

      if (req.user && req.user.role !== 'finance_admin' && req.user.role !== 'management') {
        const user = await User.findById(req.user._id).select('assignedSites').lean();
        filter.plantId = { $in: (user?.assignedSites || []).map(String) };
      }

      const currentPage = Number(page);
      const pageSize = Number(limit);
      const [total, events] = await Promise.all([
        StatusActivity.countDocuments(filter),
        StatusActivity.find(filter)
          .sort({ changedAt: -1, _id: -1 })
          .skip((currentPage - 1) * pageSize)
          .limit(pageSize)
          .populate('changedBy', 'name email')
          .lean(),
      ]);

      res.json({
        success: true,
        data: events,
        pagination: { total, page: currentPage, limit: pageSize },
      });
    } catch (error) {
      next(error);
    }
  }
);

export default router;

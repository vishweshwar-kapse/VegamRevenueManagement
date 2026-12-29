import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import path from 'path';

import authRoutes from './routes/auth';
import userRoutes from './routes/users';
import customerRoutes from './routes/customers';
import customerPlantRoutes from './routes/customerPlants';
import forecastRoutes from './routes/forecasts';
import sowRoutes from './routes/sows';
import poRoutes from './routes/pos';
import invoiceRoutes from './routes/invoices';
import dashboardRoutes from './routes/dashboard';
import reportRoutes from './routes/reports';
import entityRoutes from './routes/entities';
import currencyRateRoutes from './routes/currencyRates';
import activityLogRoutes from './routes/activityLogs';
import expenseRoutes from './routes/expenses';
import { errorHandler, notFound } from './middleware/errorHandler';
import { syncForecastStatusesAfterWrite } from './services/forecastStatus';

const app = express();

// Security headers.
// HTTP-only intranet deployment: disable the HTTPS-forcing headers so browsers
// don't upgrade asset requests to https (which the server can't answer).
// Re-enable/tune these once the app is fronted by HTTPS.
app.use(
  helmet({
    contentSecurityPolicy: false, // drops the `upgrade-insecure-requests` directive
    hsts: false, // don't send Strict-Transport-Security
  })
);

// CORS
app.use(
  cors({
    origin: process.env.CLIENT_URL || 'http://localhost:5173',
    credentials: true,
  })
);

// Logging
if (process.env.NODE_ENV !== 'test') {
  app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
}

// Body parsing
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Static file serving for uploads
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ success: true, message: 'Vegam Revenue API is running', timestamp: new Date() });
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/customers', customerRoutes);
app.use('/api/customer-plants', customerPlantRoutes);
app.use('/api/entities', entityRoutes);
app.use('/api/currency-rates', currencyRateRoutes);
app.use('/api/activity-logs', activityLogRoutes);
// Forecast statuses follow their milestones, so they are brought up to date after each change.
app.use('/api/forecasts', syncForecastStatusesAfterWrite('forecast'), forecastRoutes);
app.use('/api/sows', syncForecastStatusesAfterWrite('sow'), sowRoutes);
app.use('/api/pos', syncForecastStatusesAfterWrite('po'), poRoutes);
app.use('/api/invoices', syncForecastStatusesAfterWrite('invoice'), invoiceRoutes);
app.use('/api/expenses', expenseRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/reports', reportRoutes);

// TODO: Register these routes as they are built
// app.use('/api/payments', paymentRoutes);
// app.use('/api/cashflow', cashflowRoutes);
// app.use('/api/references', referenceRoutes);
// app.use('/api/bulk-upload', bulkUploadRoutes);
// app.use('/api/dashboard', dashboardRoutes);

// Serve the React build in production (single-origin: client + API on one port)
if (process.env.NODE_ENV === 'production') {
  const clientDist = path.join(__dirname, '../../client/dist');
  app.use(express.static(clientDist));
  // SPA fallback — any route that isn't /api or /uploads returns index.html
  app.get(/^(?!\/api|\/uploads).*/, (_req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

// 404 handler
app.use(notFound);

// Error handler (must be last)
app.use(errorHandler);

export default app;

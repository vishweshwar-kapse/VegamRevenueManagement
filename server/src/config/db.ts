import mongoose from 'mongoose';
import Forecast from '../models/Forecast';
import { syncForecastStatuses } from '../services/forecastStatus';

const connectDB = async (): Promise<void> => {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error('MONGODB_URI environment variable is not set');
  }

  // Suppress Mongoose 6 → 7 migration warning
  mongoose.set('strictQuery', true);

  try {
    const conn = await mongoose.connect(uri);
    console.log(`✅ MongoDB connected: ${conn.connection.host}`);
    await Forecast.updateMany(
      { status: 'partial_sow_partial_projected' },
      { $set: { status: 'fc_partial_projected_signed' } },
    );
    await Forecast.updateMany(
      { status: 'partial_sow_partial_closed' },
      { $set: { status: 'forecast_signed' } },
    );
    // Statuses follow the Forecast milestones; bring any that are out of step up to date.
    await syncForecastStatuses().catch((error) => console.error('Forecast status sync failed:', error));
  } catch (error) {
    console.error('❌ MongoDB connection error:', error);
    process.exit(1);
  }
};

// Handle connection events
mongoose.connection.on('disconnected', () => {
  console.warn('⚠️  MongoDB disconnected');
});

mongoose.connection.on('error', (err) => {
  console.error('MongoDB error:', err);
});

export default connectDB;

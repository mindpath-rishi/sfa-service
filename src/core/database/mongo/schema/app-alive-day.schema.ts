/**
 * When the app was running (one document per user per business day)
 * -----------------------------------------------------------------
 * Every contact from the phone (location point, stationary ping, heartbeat,
 * offline points uploaded later) marks its 5-minute slot. Working time without
 * any slot is offline time: app closed or phone off (see app-alive.ts).
 */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

export const APP_ALIVE_COLLECTION = 'user_app_alive_days';

@Schema({ timestamps: true, collection: APP_ALIVE_COLLECTION })
export class AppAliveDay {
  @Prop({ ref: 'Employee', required: true, type: String })
  userId!: string;

  /** Business-timezone calendar day, YYYY-MM-DD */
  @Prop({ required: true, type: String })
  day!: string;

  /** Slot numbers: floor(epoch ms / 5 minutes) */
  @Prop({ type: [Number], default: [] })
  slots!: number[];
}

export const AppAliveDaySchema = SchemaFactory.createForClass(AppAliveDay);
AppAliveDaySchema.index({ userId: 1, day: 1 }, { unique: true });

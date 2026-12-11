/**
 * App activity day (one document per user per business day)
 * ---------------------------------------------------------
 * Written from the mobile heartbeat whenever the app was in use that day.
 * Lets attendance-based rules (e.g. expense for managers / team leaders, who
 * do not start a work day) count a day the user worked in the app as present.
 */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

@Schema({ timestamps: true, collection: 'user_app_activity_days' })
export class AppActivityDay {
  @Prop({ ref: 'Employee', required: true, type: String })
  userId!: string;

  /** Business-timezone calendar day, YYYY-MM-DD */
  @Prop({ required: true, type: String })
  day!: string;

  /** First and last time the app was in use that day */
  @Prop({ required: true, type: Date })
  firstActiveAt!: Date;

  @Prop({ required: true, type: Date, index: true })
  lastActiveAt!: Date;
}

export const AppActivityDaySchema =
  SchemaFactory.createForClass(AppActivityDay);
AppActivityDaySchema.index({ userId: 1, day: 1 }, { unique: true });
AppActivityDaySchema.index({ userId: 1, firstActiveAt: 1 });

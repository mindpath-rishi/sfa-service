import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { BUSINESS_TIMEZONE } from 'src/core/config/timezone';
import { RedisRepository } from 'src/core/database/radis/radis.repository';
import { WorkSessionService } from './work-session.service';
import { nextRunAt, parseCloseTime } from './day-close.time';

/**
 * Every night at DAY_AUTO_CLOSE_TIME (default 23:45, business time zone)
 * ends every day the user did not end: marked autoClosed, stock carried
 * forward. A Redis lock makes it run once across API instances.
 *
 * Off by default: a day left open is ended by the salesman, who is asked to
 * do so on next opening the app (the phone holds any offline data, which a
 * server-side close would miss). Set DAY_AUTO_CLOSE=true to switch it on.
 */
@Injectable()
export class DayCloseScheduler
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(DayCloseScheduler.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly workSessions: WorkSessionService,
    private readonly redis: RedisRepository,
  ) {}

  onApplicationBootstrap() {
    if (
      process.env.DAY_AUTO_CLOSE !== 'true' ||
      process.env.NODE_ENV === 'test'
    ) {
      this.logger.log('Day auto-close is off');
      return;
    }
    this.schedule();
  }

  onModuleDestroy() {
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule() {
    const time = parseCloseTime(process.env.DAY_AUTO_CLOSE_TIME);
    const next = nextRunAt(time);
    // setTimeout per run (not setInterval) so it never drifts off the clock
    this.timer = setTimeout(() => {
      void this.run().finally(() => this.schedule());
    }, next.getTime() - Date.now());
    this.timer.unref();
    this.logger.log(
      `Day auto-close next at ${next.toISOString()} (${BUSINESS_TIMEZONE})`,
    );
  }

  private async run() {
    try {
      const acquired = await this.redis.client.set(
        'ops:lock:day-auto-close',
        String(process.pid),
        'PX',
        30 * 60_000,
        'NX',
      );
      if (acquired !== 'OK') return; // another instance runs it
    } catch (error) {
      this.logger.warn(
        `Day auto-close lock unavailable (${(error as Error).message}); running anyway`,
      );
    }
    try {
      const { data } = await this.workSessions.autoCloseOpenDays(new Date());
      this.logger.log(
        `Day auto-close: ${data.closed.length}/${data.total} closed, ${data.failed.length} failed`,
      );
      for (const f of data.failed) {
        this.logger.error(`Auto-close ${f.workSessionId} failed: ${f.error}`);
      }
    } catch (error) {
      this.logger.error(
        'Day auto-close failed',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}

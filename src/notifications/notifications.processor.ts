import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { NOTIFICATION_QUEUE } from 'src/queues/queues.module';
import {
  EmailService,
  RESERVATION_REMINDER_JOB,
  SEND_EMAIL_JOB,
  SendEmailJobData,
  ReservationReminderJobData,
} from './email.service';

@Processor(NOTIFICATION_QUEUE)
export class NotificationsProcessor extends WorkerHost {
  private readonly logger = new Logger(NotificationsProcessor.name);

  constructor(private readonly email: EmailService) {
    super();
  }

  async process(job: Job<SendEmailJobData | ReservationReminderJobData>): Promise<void> {
    switch (job.name) {
      case SEND_EMAIL_JOB:
        await this.email.deliverQueuedEmail(job.data as SendEmailJobData);
        return;
      case RESERVATION_REMINDER_JOB:
        await this.email.sendReservationReminder((job.data as ReservationReminderJobData).reservationId);
        return;
      default:
        this.logger.warn(`Unknown notification job: ${job.name}`);
    }
  }
}

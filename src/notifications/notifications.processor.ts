import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { NOTIFICATION_QUEUE } from 'src/queues/queues.module';
import {
  EmailService,
  RESERVATION_REMINDER_JOB,
  SEND_EMAIL_JOB,
  SEND_NEWSLETTER_JOB,
  SendEmailJobData,
  ReservationReminderJobData,
  SendNewsletterJobData,
} from './email.service';
import { SmsService, SEND_SMS_JOB, SendSmsJobData } from './sms.service';

@Processor(NOTIFICATION_QUEUE)
export class NotificationsProcessor extends WorkerHost {
  private readonly logger = new Logger(NotificationsProcessor.name);

  constructor(
    private readonly email: EmailService,
    private readonly sms: SmsService,
  ) {
    super();
  }

  async process(
    job: Job<SendEmailJobData | ReservationReminderJobData | SendNewsletterJobData | SendSmsJobData>,
  ): Promise<void> {
    switch (job.name) {
      case SEND_EMAIL_JOB:
        await this.email.deliverQueuedEmail(job.data as SendEmailJobData);
        return;
      case RESERVATION_REMINDER_JOB:
        await this.email.sendReservationReminder((job.data as ReservationReminderJobData).reservationId);
        return;
      case SEND_NEWSLETTER_JOB:
        await this.email.sendNewsletterToRecipient((job.data as SendNewsletterJobData).recipientId);
        return;
      case SEND_SMS_JOB:
        await this.sms.deliverQueuedSms(job.data as SendSmsJobData);
        return;
      default:
        this.logger.warn(`Unknown notification job: ${job.name}`);
    }
  }
}

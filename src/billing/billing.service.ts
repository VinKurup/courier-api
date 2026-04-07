import { Injectable } from '@nestjs/common';

@Injectable()
export class BillingService {
  async resolvePlan(_orgId: string): Promise<string> {
    // TODO: resolve from Stripe subscription. Default to 'starter' for dev.
    return 'starter';
  }
}

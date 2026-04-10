import { Controller, Post, Body, Req, Headers, BadRequestException, Logger } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Public } from 'src/auth/public.decorator';
import { PaymentsService } from './payments.service';
import { CreateCheckoutDto } from './dto/create-checkout.dto';

@Controller('payments')
export class PaymentsController {
  private readonly logger = new Logger(PaymentsController.name);

  constructor(private readonly paymentsService: PaymentsService) {}

  /** Create a Stripe Checkout Session for an order (called from any storefront) */
  @Post('checkout')
  @Public()
  async createCheckout(@Body() dto: CreateCheckoutDto) {
    return this.paymentsService.createCheckoutSession(dto.order, dto.successUrl, dto.cancelUrl);
  }

  /** Stripe webhook endpoint */
  @Post('webhook')
  @Public()
  async handleWebhook(@Req() req: RawBodyRequest<Request>, @Headers('stripe-signature') signature: string) {
    const rawBody = req.rawBody;
    if (!rawBody) {
      throw new BadRequestException('Missing raw body');
    }
    if (!signature) {
      throw new BadRequestException('Missing stripe-signature header');
    }

    let event;
    try {
      event = this.paymentsService.constructEvent(rawBody, signature);
    } catch {
      this.logger.warn('Invalid Stripe webhook signature');
      throw new BadRequestException('Invalid webhook signature');
    }

    await this.paymentsService.handleWebhookEvent(event);

    return { received: true };
  }
}

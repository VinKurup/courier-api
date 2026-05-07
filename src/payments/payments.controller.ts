import { Controller, Post, Get, Body, Req, Headers, BadRequestException, Logger } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Public } from 'src/auth/public.decorator';
import { Roles } from 'src/auth/roles.decorator';
import { PaymentsService } from './payments.service';
import { CreateOrderDto } from 'src/dispatch/dto/create-order.dto';
import { ConnectOnboardingDto } from './dto/connect-onboarding.dto';

@Controller('payments')
export class PaymentsController {
  private readonly logger = new Logger(PaymentsController.name);

  constructor(private readonly paymentsService: PaymentsService) {}

  /**
   * Storefront customer checkout. Creates the order; for ONLINE returns a
   * PaymentIntent client_secret for the Stripe Payment Element to confirm.
   * For IN_STORE returns just the order id (no Stripe call).
   */
  @Post('checkout')
  @Public()
  async checkout(@Body() dto: CreateOrderDto) {
    return this.paymentsService.checkout(dto);
  }

  /** Start Stripe Connect onboarding for the current restaurant org */
  @Post('connect/onboarding')
  @Roles('org:admin')
  async startConnectOnboarding(@Req() req: Request, @Body() dto: ConnectOnboardingDto) {
    return this.paymentsService.createConnectOnboardingLink(req.organization!.id, dto.refreshUrl, dto.returnUrl);
  }

  /** Get current Connect onboarding status for the org */
  @Get('connect/status')
  @Roles('org:admin')
  async getConnectStatus(@Req() req: Request) {
    return this.paymentsService.getConnectStatus(req.organization!.id);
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

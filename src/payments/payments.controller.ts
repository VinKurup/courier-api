import { Controller, Post, Get, Body, Param, Req, Headers, BadRequestException, Logger } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Public } from 'src/auth/public.decorator';
import { Roles } from 'src/auth/roles.decorator';
import { PaymentsService } from './payments.service';
import { CreateOrderDto } from 'src/dispatch/dto/create-order.dto';
import { ConnectOnboardingDto } from './dto/connect-onboarding.dto';
import { RefundOrderDto } from './dto/refund-order.dto';
import { ShopperBridgeService } from 'src/auth/shopper-bridge.service';
import { SHOPPER_SESSION_COOKIE } from 'src/auth/bridged-shopper-auth.decorator';

@Controller('payments')
export class PaymentsController {
  private readonly logger = new Logger(PaymentsController.name);

  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly shopperBridge: ShopperBridgeService,
  ) {}

  /**
   * Storefront customer checkout. Creates the order; for ONLINE returns a
   * PaymentIntent client_secret for the Stripe Payment Element to confirm.
   * For IN_STORE returns just the order id (no Stripe call).
   *
   * Optionally accepts a bridge session cookie — if present and valid for
   * the request Origin, the order's Customer row is linked to the shopper's
   * accountId so loyalty accrues. Invalid/absent cookie = guest checkout.
   */
  @Post('checkout')
  @Public()
  async checkout(@Req() req: Request, @Body() dto: CreateOrderDto) {
    const accountId = await this.resolveShopperAccountId(req);
    return this.paymentsService.checkout(dto, { accountId });
  }

  private async resolveShopperAccountId(req: Request): Promise<string | undefined> {
    const cookieHeader = req.headers.cookie;
    if (!cookieHeader) return undefined;
    const sessionId = readCookie(cookieHeader, SHOPPER_SESSION_COOKIE);
    if (!sessionId) return undefined;
    const session = await this.shopperBridge.getSession(sessionId);
    if (!session) return undefined;
    const origin = req.headers.origin;
    // Tenant binding: refuse to link the order if the request origin doesn't
    // match the session's bound tenant. Better to silently fall back to
    // guest than to attribute the order to the wrong tenant.
    if (origin && origin !== session.tenantOrigin) {
      this.logger.warn(`Bridge session origin mismatch on checkout: ${origin} vs ${session.tenantOrigin}`);
      return undefined;
    }
    return session.shopperId;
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

  /**
   * Refund an online-paid order (full or partial). org:admin only — refunds
   * move money, so they're gated by role and recorded with the acting operator
   * + reason on the order, rather than capped by some arbitrary ceiling.
   */
  @Post('orders/:orderId/refund')
  @Roles('org:admin')
  async refundOrder(@Req() req: Request, @Param('orderId') orderId: string, @Body() dto: RefundOrderDto) {
    return this.paymentsService.refundOrder(orderId, req.organization!.id, {
      amountInCents: dto.amountInCents,
      reason: dto.reason,
      operatorId: req.user?.id,
    });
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

function readCookie(cookieHeader: string, name: string): string | null {
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

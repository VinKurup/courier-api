import { Logger } from '@nestjs/common';
import { AttributionService } from '../attribution/attribution.service';

const logger = new Logger('DispatchAttribution');

/** Best-effort: tag the order with its source message. Never throws into checkout. */
export async function applyAttribution(
  attribution: AttributionService,
  order: { id: string; totalInCents: number },
  attributionToken: string | undefined,
): Promise<void> {
  if (!attributionToken) return;
  try {
    await attribution.recordConversion(attributionToken, order.id, order.totalInCents);
  } catch (e) {
    logger.warn(`attribution failed for order ${order.id}: ${e instanceof Error ? e.message : e}`);
  }
}

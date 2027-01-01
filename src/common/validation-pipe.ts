import { ValidationPipe } from '@nestjs/common';

/**
 * Drops body and query fields the DTO doesn't declare, because services pass DTOs straight to Prisma.
 * A DTO property without a class-validator decorator counts as undeclared and is dropped too.
 */
export const validationPipe = new ValidationPipe({ whitelist: true });

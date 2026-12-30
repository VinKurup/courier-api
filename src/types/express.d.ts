import { Organization, Operator } from 'src/generated/prisma/client';
import { AuthMethod } from 'src/auth/auth.service';

declare global {
  namespace Express {
    export interface Request {
      user?: Operator;
      organization?: Organization;
      role?: string;
      plan?: string;
      authMethod?: AuthMethod;
      shopper?: { id: string };
      posRestaurantId?: string;
      bridgeSession?: { shopperId: string; organizationId: string; tenantOrigin: string };
    }
  }
}

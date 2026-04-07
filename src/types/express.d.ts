import { Organization, User } from 'src/generated/prisma/client';
import { AuthMethod } from 'src/auth/auth.service';

declare global {
  namespace Express {
    export interface Request {
      user?: User;
      organization?: Organization;
      role?: string;
      plan?: string;
      authMethod?: AuthMethod;
    }
  }
}

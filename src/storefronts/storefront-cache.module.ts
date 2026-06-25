import { Global, Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { StorefrontCacheService } from './storefront-cache.service';

/**
 * Global so any write service can inject StorefrontCacheService to invalidate
 * the by-host cache after an edit, without each feature module importing the
 * storefronts module (which would risk dependency cycles).
 */
@Global()
@Module({
  imports: [PrismaModule],
  providers: [StorefrontCacheService],
  exports: [StorefrontCacheService],
})
export class StorefrontCacheModule {}

import './instrument';
import { NestFactory } from '@nestjs/core';
import { type NestExpressApplication } from '@nestjs/platform-express';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { apiReference } from '@scalar/nestjs-api-reference';
import { RedisIoAdapter } from './redis-io.adapter';
import { PrismaService } from './prisma/prisma.service';
import { SeoService } from './seo/seo.service';
import { SpaFallbackFilter } from './seo/spa-fallback.filter';
import { buildCorsOriginChecker } from './cors';

const role = process.env.ROLE ?? 'all';

async function bootstrap() {
  if (role === 'worker') {
    const app = await NestFactory.createApplicationContext(AppModule);
    app.enableShutdownHooks();
    return;
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });

  const prisma = app.get(PrismaService);

  app.set('trust proxy', 1);
  // A whole menu from a POS can be over the default 100 kB.
  app.useBodyParser('json', { limit: '2mb' });
  app.enableShutdownHooks();
  app.enableCors({
    origin: buildCorsOriginChecker(prisma),
    credentials: true,
  });

  const redisIoAdapter = new RedisIoAdapter(app);
  await redisIoAdapter.connectToRedis(process.env.QUEUE_URL ?? 'redis://localhost:6379');
  app.useWebSocketAdapter(redisIoAdapter);

  app.setGlobalPrefix('v1', {
    exclude: ['health', 'status', 'queues', 'webhooks/*path', 'mcp', 'robots.txt', 'sitemap.xml', 'sitemap-index.xml'],
  });

  const config = new DocumentBuilder()
    .setTitle('RunYourTable')
    .setDescription('RunYourTable API — restaurant e-commerce + delivery network')
    .setVersion('1.0')
    .addBearerAuth()
    .addSecurityRequirements('bearer')
    .build();

  if (process.env.ENABLE_DOCS === 'true') {
    const internalDoc = () => SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('internal', app, internalDoc);

    app.use(
      '/docs',
      apiReference({
        pageTitle: 'RunYourTable API Reference',
        theme: 'default',
        url: '/internal-json',
      }),
    );
  }

  // Storefront SPA + per-tenant SEO. Static assets (bundled JS/CSS/images)
  // are served from the configured dist path; anything that doesn't match a
  // static file or a Nest route falls through to SpaFallbackFilter, which
  // injects per-tenant SEO into the SPA shell. Disabled when no dist path
  // is set (e.g. local dev where storefront-web runs on its own Vite server).
  const seo = app.get(SeoService);
  if (seo.hasDistPath()) {
    app.useStaticAssets(process.env.STOREFRONT_DIST_PATH!, { index: false });
    app.useGlobalFilters(new SpaFallbackFilter(seo));
  }

  await app.listen(process.env.PORT ?? 4000);
}
void bootstrap();

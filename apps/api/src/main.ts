import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import helmetImport from 'helmet';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { RuntimeConfigService } from './security/security.module.js';
import { PostgresExceptionFilter } from './pg-exception.filter.js';

const helmetMiddleware =
  typeof helmetImport === 'function'
    ? helmetImport
    : (helmetImport as unknown as { default: typeof helmetImport }).default;

export async function createConvocationApiApp(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn']
  });
  const config = app.get(RuntimeConfigService);

  app.use(
    helmetMiddleware({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' }
    })
  );
  app.useGlobalFilters(new PostgresExceptionFilter());
  app.useBodyParser('json', { limit: '1mb' });
  app.enableCors({
    origin: [config.webOrigin, 'http://localhost:3300', 'http://127.0.0.1:3300'],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-step-up-token'],
    credentials: true
  });

  return app;
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('/dist/main.js') || process.argv[1].endsWith('\\dist\\main.js'));

if (isDirectEntry) {
  const app = await createConvocationApiApp();
  const config = app.get(RuntimeConfigService);
  // Bind 0.0.0.0 so container platforms (Railway, Fly, Render, Docker) can route
  // to the service. Override with HOST for a stricter local bind if desired.
  await app.listen(config.port, config.host);
  process.stdout.write(`ConvocationOS API listening on http://${config.host}:${config.port}\n`);
}

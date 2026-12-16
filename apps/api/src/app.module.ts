import { Controller, Get, Module } from '@nestjs/common';
import { SecurityModule } from './security/security.module.js';
import { AuthModule } from './auth/auth.module.js';
import { OrganisationModule } from './organisation/organisation.module.js';
import { OperationsModule } from './operations/operations.module.js';
import { GovernanceModule } from './governance/governance.module.js';
import { WhatsAppModule } from './whatsapp/whatsapp.module.js';

@Controller('api/v1/health')
export class HealthController {
  @Get()
  check() {
    return {
      service: 'convocationos-api',
      status: 'OPERATIONAL',
      timestamp: new Date().toISOString()
    };
  }
}

@Module({
  imports: [
    SecurityModule,
    AuthModule,
    OrganisationModule,
    OperationsModule,
    GovernanceModule,
    WhatsAppModule
  ],
  controllers: [HealthController]
})
export class AppModule {}

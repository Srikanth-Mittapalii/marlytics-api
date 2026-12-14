import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { bootstrapService, CommonModule, loadConfig } from '../../../libs/common/src';
import { AuthController, MeController, PlatformController, WorkspaceController } from './identity.controller';
import { IdentityService } from './identity.service';
import { PlatformService } from './platform.service';

const cfg = loadConfig('identity', { signsTokens: true });

@Module({
  imports: [CommonModule.forRoot(cfg, 'identity')],
  controllers: [AuthController, MeController, WorkspaceController, PlatformController],
  providers: [IdentityService, PlatformService]
})
class IdentityModule {}

bootstrapService(IdentityModule, cfg, 'Identity Service').catch((e) => {
  console.error(e);
  process.exit(1);
});

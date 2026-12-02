import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { bootstrapService, CommonModule, loadConfig } from '../../../libs/common/src';
import { AuthController, MeController, WorkspaceController } from './identity.controller';
import { IdentityService } from './identity.service';

const cfg = loadConfig('identity', { signsTokens: true });

@Module({
  imports: [CommonModule.forRoot(cfg, 'identity')],
  controllers: [AuthController, MeController, WorkspaceController],
  providers: [IdentityService]
})
class IdentityModule {}

bootstrapService(IdentityModule, cfg, 'Identity Service').catch((e) => {
  console.error(e);
  process.exit(1);
});

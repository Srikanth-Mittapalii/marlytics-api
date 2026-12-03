import 'reflect-metadata';
import { Body, Controller, Delete, Get, HttpCode, Module, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeEndpoint, ApiProperty, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { ChannelKey, MVP_CHANNELS } from '../../../libs/contracts/src';
import { AuthUser, bootstrapService, CommonModule, CurrentUser, Internal, loadConfig, RequirePermission, WorkspaceId, WorkspaceScoped } from '../../../libs/common/src';
import { ChannelService } from './channel.service';

const cfg = loadConfig('channels');
const WS = /^ws_[a-f0-9]{24}$/;

class CompleteDto {
  @ApiProperty() @IsString() @MinLength(20) @MaxLength(100) state: string;
  @ApiProperty({ example: 'sim_demo1234' }) @IsString() @MaxLength(2000) code: string; // real network codes (Meta) are several hundred characters
}
class ConsentDto {
  @IsString() @MinLength(20) @MaxLength(100) state: string;
  @IsString() @MinLength(1) @MaxLength(60) username: string;
  @IsString() @MinLength(1) @MaxLength(100) password: string;
  @IsBoolean() allow: boolean;
}
class InternalPublishDto {
  @IsString() @Matches(WS) workspaceId: string;
  @IsString() @MaxLength(120) externalRef: string;
  @IsString() @MaxLength(70000) caption: string;
  @IsString() @MaxLength(300) title: string;
  @IsArray() @ArrayMaxSize(10) media: unknown[];
}
class InternalReplyDto {
  @IsString() @Matches(WS) workspaceId: string;
  @IsString() @MaxLength(3000) text: string;
  @IsString() @MaxLength(120) ref: string;
}
class InternalQuery {
  @IsString() @Matches(WS) workspaceId: string;
  @IsOptional() @IsString() @MaxLength(4000) ids?: string;
}

@ApiTags('channels')
@ApiBearerAuth()
@ApiSecurity('workspace')
@Controller('channels')
class ChannelController {
  constructor(private readonly svc: ChannelService) {}

  @Get('capabilities')
  capabilities() { return this.svc.capabilities(); }

  @WorkspaceScoped() @Get('accounts')
  list(@WorkspaceId() ws: string) { return this.svc.list(ws); }

  @RequirePermission('channels.manage') @Post('connect/:channel/start')
  start(@WorkspaceId() ws: string, @CurrentUser() u: AuthUser, @Param('channel') channel: string) {
    return this.svc.startConnect(ws, u.id, channel as ChannelKey); // validated against MVP_CHANNELS in the service
  }

  @RequirePermission('channels.manage') @Post('connect/:channel/simulated-consent') @HttpCode(200)
  consent(@WorkspaceId() ws: string, @CurrentUser() u: AuthUser, @Param('channel') channel: string, @Body() dto: ConsentDto) {
    return this.svc.simulateConsent(ws, u.id, channel, dto.state, dto.username, dto.password, dto.allow);
  }

  @RequirePermission('channels.manage') @Post('connect/complete')
  complete(@WorkspaceId() ws: string, @CurrentUser() u: AuthUser, @Body() dto: CompleteDto) { return this.svc.completeConnect(ws, u.id, dto.state, dto.code); }

  @RequirePermission('channels.manage') @Delete('accounts/:id') @HttpCode(204)
  async disconnect(@WorkspaceId() ws: string, @Param('id') id: string) { await this.svc.disconnect(ws, id); }
}

@Controller('internal/channels')
class InternalChannelController {
  constructor(private readonly svc: ChannelService) {}

  @ApiExcludeEndpoint() @Internal() @Get('accounts')
  async accounts(@Query() q: InternalQuery) { return (await this.svc.list(q.workspaceId)).map((a) => ({ _id: a._id, channel: a.channel, status: a.status })); }

  @ApiExcludeEndpoint() @Internal() @Post(':accountId/publish') @HttpCode(200)
  publish(@Param('accountId') id: string, @Body() dto: InternalPublishDto) { return this.svc.publish(dto.workspaceId, id, dto); }

  @ApiExcludeEndpoint() @Internal() @Get(':accountId/metrics')
  metrics(@Param('accountId') id: string, @Query() q: InternalQuery) { return this.svc.metrics(q.workspaceId, id, (q.ids || '').split(',').filter(Boolean)); }

  @ApiExcludeEndpoint() @Internal() @Get(':accountId/posts/:postId/comments')
  comments(@Param('accountId') id: string, @Param('postId') postId: string, @Query() q: InternalQuery) { return this.svc.comments(q.workspaceId, id, postId); }

  @ApiExcludeEndpoint() @Internal() @Post(':accountId/comments/:commentId/reply') @HttpCode(200)
  reply(@Param('accountId') id: string, @Param('commentId') commentId: string, @Body() dto: InternalReplyDto) { return this.svc.reply(dto.workspaceId, id, commentId, dto.text, dto.ref); }
}

@Module({ imports: [CommonModule.forRoot(cfg, 'channels')], controllers: [ChannelController, InternalChannelController], providers: [ChannelService] })
class ChannelModule {}

bootstrapService(ChannelModule, cfg, 'Channel Service').catch((e) => { console.error(e); process.exit(1); });

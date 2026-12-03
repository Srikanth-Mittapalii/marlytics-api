import 'reflect-metadata';
import { Body, Controller, Delete, Get, Headers, HttpCode, Module, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Role, validateForChannels, ChannelKey } from '../../../libs/contracts/src';
import { AuthUser, BadRequest, bootstrapService, CommonModule, CurrentRole, CurrentUser, loadConfig, Public, RequirePermission, WorkspaceId, WorkspaceScoped } from '../../../libs/common/src';
import { ContentService } from './content.service';
import { MediaService } from './media.service';
import { CreatePostDto, DecisionDto, ScheduleDto, UpdatePostDto, VersionDto } from './dto';

const cfg = loadConfig('content');

@ApiTags('posts')
@ApiBearerAuth()
@ApiSecurity('workspace')
@Controller()
class ContentController {
  constructor(private readonly svc: ContentService) {}

  @WorkspaceScoped() @Get('posts')
  list(@WorkspaceId() ws: string, @Query('status') status?: string, @Query('from') from?: string, @Query('to') to?: string) { return this.svc.list(ws, { status, from, to }); }

  @RequirePermission('content.write') @Post('posts')
  create(@WorkspaceId() ws: string, @Body() dto: CreatePostDto) { return this.svc.create(ws, dto); }

  /** Check a draft against channel rules without saving (live feedback in Content Studio). */
  @WorkspaceScoped() @Post('posts/validate') @HttpCode(200)
  validate(@Body() dto: CreatePostDto) {
    return { issues: validateForChannels({ ...dto, channels: dto.channels as ChannelKey[], variants: dto.variants as any }) };
  }

  @WorkspaceScoped() @Get('posts/:id')
  get(@WorkspaceId() ws: string, @Param('id') id: string) { return this.svc.get(ws, id); }

  @RequirePermission('content.write') @Patch('posts/:id')
  update(@WorkspaceId() ws: string, @Param('id') id: string, @Body() dto: UpdatePostDto) { return this.svc.update(ws, id, dto); }

  @RequirePermission('content.write') @Delete('posts/:id') @HttpCode(204)
  async remove(@WorkspaceId() ws: string, @Param('id') id: string) { await this.svc.remove(ws, id); }

  @RequirePermission('content.write') @Post('posts/:id/submit') @HttpCode(200)
  submit(@WorkspaceId() ws: string, @CurrentRole() role: Role, @Param('id') id: string, @Body() dto: VersionDto) { return this.svc.submit(ws, id, dto.version, role); }

  @RequirePermission('approvals.decide') @Post('posts/:id/approve') @HttpCode(200)
  approve(@WorkspaceId() ws: string, @CurrentRole() role: Role, @Param('id') id: string, @Body() dto: DecisionDto) { return this.svc.decide(ws, id, dto, 'approved', role); }

  @RequirePermission('approvals.decide') @Post('posts/:id/request-changes') @HttpCode(200)
  requestChanges(@WorkspaceId() ws: string, @CurrentRole() role: Role, @Param('id') id: string, @Body() dto: DecisionDto) { return this.svc.decide(ws, id, dto, 'changes_requested', role); }

  @RequirePermission('content.write') @Post('posts/:id/schedule') @HttpCode(200)
  schedule(@WorkspaceId() ws: string, @Param('id') id: string, @Body() dto: ScheduleDto) { return this.svc.schedule(ws, id, dto); }

  @RequirePermission('content.write') @Post('posts/:id/unschedule') @HttpCode(200)
  unschedule(@WorkspaceId() ws: string, @Param('id') id: string, @Body() dto: VersionDto) { return this.svc.cancel(ws, id, dto.version); }

  @WorkspaceScoped() @Get('approvals')
  approvals(@WorkspaceId() ws: string) { return this.svc.approvals(ws); }

  @WorkspaceScoped() @Get('calendar')
  calendar(@WorkspaceId() ws: string, @Query('from') from: string, @Query('to') to: string) {
    const f = new Date(from), t = new Date(to);
    if (isNaN(+f) || isNaN(+t) || t < f || +t - +f > 100 * 86_400_000) throw BadRequest('invalid_range', 'Send from and to as dates, at most 100 days apart.');
    return this.svc.calendar(ws, f, t);
  }
}

@ApiTags('media')
@Controller('media')
class MediaController {
  constructor(private readonly svc: MediaService) {}

  /** Raw image upload: Content-Type image/jpeg or image/png, optional X-File-Name header. Returns the media reference to put in a post. */
  @ApiBearerAuth() @ApiSecurity('workspace') @RequirePermission('content.write') @Post() @HttpCode(201)
  upload(@WorkspaceId() ws: string, @CurrentUser() u: AuthUser, @Req() req: any, @Headers('x-file-name') name?: string) {
    return this.svc.upload(ws, u.id, req.body, name ? decodeURIComponent(name) : undefined);
  }

  /** Public, unguessable URL: Instagram downloads the image from here when publishing. */
  @Public() @Get('files/:id')
  async file(@Param('id') id: string, @Res() res: any) {
    const f = await this.svc.file(id);
    res.setHeader('Content-Type', f.mime);
    res.setHeader('Content-Length', String(f.size));
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    f.stream.pipe(res);
  }
}

@Module({ imports: [CommonModule.forRoot(cfg, 'content')], controllers: [ContentController, MediaController], providers: [ContentService, MediaService] })
class ContentModule {}

bootstrapService(ContentModule, cfg, 'Content Service').catch((e) => { console.error(e); process.exit(1); });

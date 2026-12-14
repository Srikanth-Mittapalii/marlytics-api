import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { createPublicKey } from 'node:crypto';
import { Inject } from '@nestjs/common';
import { Role } from '../../../libs/contracts/src';
import { AppConfig, AuthUser, CONFIG, CurrentRole, CurrentUser, Public, RequirePermission, RequirePlatformRole, WorkspaceId, WorkspaceScoped } from '../../../libs/common/src';
import { ChangeRoleDto, CreateWorkspaceDto, InviteMemberDto, LoginDto, ProfileDto, RefreshDto, RegisterDto, UpdateWorkspaceDto } from './dto';
import { IdentityService } from './identity.service';
import { CreateAdminDto, CreateOrgDto, OnboardWorkspaceDto, SetDisabledDto } from './platform.dto';
import { PlatformService } from './platform.service';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly svc: IdentityService) {}

  @Public() @Post('register')
  register(@Body() dto: RegisterDto) { return this.svc.register(dto); }

  @Public() @Post('login') @HttpCode(200)
  login(@Body() dto: LoginDto) { return this.svc.login(dto.email, dto.password); }

  @Public() @Post('refresh') @HttpCode(200)
  refresh(@Body() dto: RefreshDto) { return this.svc.rotate(dto.refreshToken); }

  @Public() @Post('logout') @HttpCode(204)
  async logout(@Body() dto: RefreshDto) { await this.svc.logout(dto.refreshToken); }
}

@ApiTags('me')
@ApiBearerAuth()
@Controller()
export class MeController {
  constructor(private readonly svc: IdentityService, @Inject(CONFIG) private readonly cfg: AppConfig) {}

  @Get('me')
  me(@CurrentUser() u: AuthUser) { return this.svc.me(u.id); }

  @Post('workspaces')
  create(@CurrentUser() u: AuthUser, @Body() dto: CreateWorkspaceDto) { return this.svc.createWorkspace(u.id, dto); }

  /** Public verification key, so other systems can validate Marlytics access tokens. */
  @Public() @Get('.well-known/jwks.json')
  jwks() {
    const jwk = createPublicKey(this.cfg.jwtPublicKey).export({ format: 'jwk' });
    return { keys: [{ ...jwk, kid: 'k1', use: 'sig', alg: 'RS256' }] };
  }
}

/** Platform administration. 404 for everyone who is not a super admin / admin; see RequirePlatformRole. */
@ApiTags('platform')
@ApiBearerAuth()
@Controller('platform')
export class PlatformController {
  constructor(private readonly svc: PlatformService) {}

  @RequirePlatformRole('superadmin', 'admin') @Get('overview')
  overview(@CurrentUser() u: AuthUser) { return this.svc.overview(u.id); }

  @RequirePlatformRole('superadmin') @Get('admins')
  admins(@CurrentUser() u: AuthUser) { return this.svc.listAdmins(u.id); }

  @RequirePlatformRole('superadmin') @Post('admins')
  createAdmin(@CurrentUser() u: AuthUser, @Body() dto: CreateAdminDto) { return this.svc.createAdmin(u.id, dto); }

  @RequirePlatformRole('superadmin') @Patch('admins/:id') @HttpCode(200)
  setAdmin(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() dto: SetDisabledDto) { return this.svc.setAdminDisabled(u.id, id, dto.disabled); }

  @RequirePlatformRole('superadmin') @Get('users')
  users(@CurrentUser() u: AuthUser) { return this.svc.listUsers(u.id); }

  @RequirePlatformRole('superadmin', 'admin') @Get('organizations')
  orgs(@CurrentUser() u: AuthUser) { return this.svc.listOrgs(u.id); }

  @RequirePlatformRole('superadmin', 'admin') @Post('organizations')
  createOrg(@CurrentUser() u: AuthUser, @Body() dto: CreateOrgDto) { return this.svc.createOrg(u.id, dto); }

  @RequirePlatformRole('superadmin', 'admin') @Get('organizations/:id')
  org(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.getOrg(u.id, id); }

  @RequirePlatformRole('superadmin', 'admin') @Post('organizations/:id/workspaces')
  onboard(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() dto: OnboardWorkspaceDto) { return this.svc.onboardWorkspace(u.id, id, dto); }

  @RequirePlatformRole('superadmin', 'admin') @Get('workspaces')
  workspaces(@CurrentUser() u: AuthUser) { return this.svc.listWorkspaces(u.id); }

  @RequirePlatformRole('superadmin', 'admin') @Get('audit')
  audit(@CurrentUser() u: AuthUser) { return this.svc.listAudit(u.id); }
}

@ApiTags('workspace')
@ApiBearerAuth()
@ApiSecurity('workspace')
@Controller('workspace')
export class WorkspaceController {
  constructor(private readonly svc: IdentityService) {}

  @WorkspaceScoped() @Get()
  get(@WorkspaceId() ws: string) { return this.svc.getWorkspace(ws); }

  @RequirePermission('settings.write') @Patch()
  update(@WorkspaceId() ws: string, @Body() dto: UpdateWorkspaceDto) { return this.svc.updateWorkspace(ws, dto); }

  @WorkspaceScoped() @Get('members')
  members(@WorkspaceId() ws: string) { return this.svc.listMembers(ws); }

  @RequirePermission('members.manage') @Post('members')
  invite(@WorkspaceId() ws: string, @CurrentRole() role: Role, @Body() dto: InviteMemberDto) { return this.svc.invite(ws, role, dto); }

  @RequirePermission('members.manage') @Patch('members/:userId')
  changeRole(@WorkspaceId() ws: string, @CurrentRole() role: Role, @Param('userId') userId: string, @Body() dto: ChangeRoleDto) { return this.svc.changeRole(ws, role, userId, dto); }

  @RequirePermission('members.manage') @Delete('members/:userId') @HttpCode(204)
  async remove(@WorkspaceId() ws: string, @CurrentRole() role: Role, @Param('userId') userId: string) { await this.svc.removeMember(ws, role, userId); }

  @WorkspaceScoped() @Get('profile')
  profile(@WorkspaceId() ws: string) { return this.svc.getProfile(ws); }

  @RequirePermission('profile.write') @Put('profile')
  saveProfile(@WorkspaceId() ws: string, @Body() dto: ProfileDto) { return this.svc.saveProfile(ws, dto); }

  @RequirePermission('members.manage') @Get('audit')
  audit(@WorkspaceId() ws: string, @Query('limit') limit?: string) { return this.svc.listAudit(ws, Number(limit) || 100); }
}

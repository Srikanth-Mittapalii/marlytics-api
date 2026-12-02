import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsObject, IsOptional, IsString, Matches, MaxLength, Min, MinLength, ValidateNested
} from 'class-validator';
import { CUSTOMER_TYPES, INDUSTRY_PACKS, ROLES } from '../../../libs/contracts/src';

export class RegisterDto {
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(80) name: string;
  @ApiProperty() @IsEmail() @MaxLength(254) email: string;
  @ApiProperty({ description: '10+ characters with a letter and a number' })
  @IsString() @MinLength(10) @MaxLength(128) @Matches(/(?=.*[A-Za-z])(?=.*\d)/, { message: 'password must contain a letter and a number' })
  password: string;
}

export class LoginDto {
  @ApiProperty() @IsEmail() @MaxLength(254) email: string;
  @ApiProperty() @IsString() @MaxLength(128) password: string;
}

export class RefreshDto {
  @ApiProperty() @IsString() @MinLength(20) @MaxLength(200) refreshToken: string;
}

export class IntentDto {
  @ApiProperty() @IsString() @Matches(/^[a-z][a-z0-9_]{1,30}$/) key: string;
  @ApiProperty() @IsString() @MaxLength(40) label: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() lead?: boolean;
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) @MaxLength(40, { each: true }) keywords: string[];
}

export class CreateWorkspaceDto {
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(80) name: string;
  @ApiProperty({ enum: CUSTOMER_TYPES }) @IsIn(CUSTOMER_TYPES as unknown as string[]) customerType: string;
  @ApiProperty({ enum: Object.keys(INDUSTRY_PACKS) }) @IsIn(Object.keys(INDUSTRY_PACKS)) industry: string;
  @ApiProperty() @IsString() @MaxLength(60) country: string;
  @ApiProperty({ example: 'Asia/Kolkata' }) @IsString() @Matches(/^[A-Za-z_]+\/[A-Za-z_\/-]+$|^UTC$/) timezone: string;
  @ApiProperty({ example: 'INR' }) @IsString() @Matches(/^[A-Z]{3}$/) currency: string;
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMaxSize(10) @IsString({ each: true }) languages: string[];
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMaxSize(10) @IsString({ each: true }) goals: string[];
  @ApiProperty() @IsBoolean() approvalRequired: boolean;
  @ApiPropertyOptional({ enum: ['US', 'EU', 'IN'] }) @IsOptional() @IsIn(['US', 'EU', 'IN']) dataResidency?: string;
  @ApiPropertyOptional({ type: [IntentDto] }) @IsOptional() @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => IntentDto) extraIntents?: IntentDto[];
}

export class UpdateWorkspaceDto {
  @ApiProperty({ description: 'Version you last read (optimistic concurrency)' }) @IsInt() @Min(1) version: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(2) @MaxLength(80) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Matches(/^[A-Za-z_]+\/[A-Za-z_\/-]+$|^UTC$/) timezone?: string;
  @ApiPropertyOptional() @IsOptional() @IsArray() @ArrayMaxSize(10) @IsString({ each: true }) languages?: string[];
  @ApiPropertyOptional() @IsOptional() @IsArray() @ArrayMaxSize(10) @IsString({ each: true }) goals?: string[];
  @ApiPropertyOptional() @IsOptional() @IsBoolean() approvalRequired?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() autoApproveLowRisk?: boolean;
}

export class InviteMemberDto {
  @ApiProperty() @IsEmail() @MaxLength(254) email: string;
  @ApiProperty({ enum: ROLES }) @IsIn(ROLES as unknown as string[]) role: string;
}

export class ChangeRoleDto {
  @ApiProperty({ enum: ROLES }) @IsIn(ROLES as unknown as string[]) role: string;
}

export class ProfileDto {
  @ApiProperty({ description: 'Version you last read; 0 when creating' }) @IsInt() @Min(0) version: number;
  @ApiProperty({ example: { about: 'Multi-speciality hospital', audience: 'Families in Hyderabad', tone: 'Warm, reassuring' } })
  @IsObject() fields: Record<string, string>;
  @ApiProperty({ description: 'Which fields a person has confirmed (AI-suggested fields start unconfirmed)' }) @IsObject() confirmed: Record<string, boolean>;
}

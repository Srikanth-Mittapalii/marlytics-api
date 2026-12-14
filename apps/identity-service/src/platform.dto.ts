import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsEmail, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { CUSTOMER_TYPES, INDUSTRY_PACKS, ORG_TYPES } from '../../../libs/contracts/src';

const PASSWORD_RULE = /(?=.*[A-Za-z])(?=.*\d)/;

export class CreateAdminDto {
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(80) name: string;
  @ApiProperty() @IsEmail() @MaxLength(254) email: string;
  @ApiPropertyOptional({ description: '10+ characters with a letter and a number. Omit to have one generated and shown once.' })
  @IsOptional() @IsString() @MinLength(10) @MaxLength(128) @Matches(PASSWORD_RULE, { message: 'password must contain a letter and a number' })
  password?: string;
}

export class SetDisabledDto {
  @ApiProperty() @IsBoolean() disabled: boolean;
}

export class CreateOrgDto {
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(80) name: string;
  @ApiProperty({ enum: ORG_TYPES }) @IsIn(ORG_TYPES as unknown as string[]) type: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) contactName?: string;
  @ApiPropertyOptional() @IsOptional() @IsEmail() @MaxLength(254) contactEmail?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) notes?: string;
}

export class OnboardWorkspaceDto {
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(80) name: string;
  @ApiProperty({ enum: CUSTOMER_TYPES }) @IsIn(CUSTOMER_TYPES as unknown as string[]) customerType: string;
  @ApiProperty({ enum: Object.keys(INDUSTRY_PACKS) }) @IsIn(Object.keys(INDUSTRY_PACKS)) industry: string;
  @ApiProperty() @IsString() @MaxLength(60) country: string;
  @ApiProperty({ example: 'Asia/Kolkata' }) @IsString() @Matches(/^[A-Za-z_]+\/[A-Za-z_\/-]+$|^UTC$/) timezone: string;
  @ApiProperty({ example: 'INR' }) @IsString() @Matches(/^[A-Z]{3}$/) currency: string;
  @ApiProperty({ description: 'Person who will own the workspace' }) @IsString() @MinLength(2) @MaxLength(80) ownerName: string;
  @ApiProperty() @IsEmail() @MaxLength(254) ownerEmail: string;
  @ApiPropertyOptional({ description: 'Only used when the owner has no account yet. Omit to generate one, shown once.' })
  @IsOptional() @IsString() @MinLength(10) @MaxLength(128) @Matches(PASSWORD_RULE, { message: 'password must contain a letter and a number' })
  ownerPassword?: string;
}

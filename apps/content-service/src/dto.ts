import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsDateString, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUrl, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { MVP_CHANNELS } from '../../../libs/contracts/src';

export class MediaDto {
  @ApiProperty({ enum: ['image', 'video'] }) @IsIn(['image', 'video']) type: 'image' | 'video';
  @ApiProperty() @IsString() @MaxLength(200) name: string;
  @ApiProperty({ example: '1:1' }) @IsIn(['1:1', '4:5', '16:9', '9:16', '1.91:1']) ratio: string;
  @ApiProperty() @IsNumber() @Min(0) @Max(4096) sizeMB: number;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) @Max(43200) durationSec?: number;
  @ApiPropertyOptional() @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) url?: string;
  @ApiPropertyOptional({ description: 'Id returned by POST /media' }) @IsOptional() @Matches(/^med_[A-Za-z0-9_-]{20,40}$/) mediaId?: string;
}

export class VariantDto {
  @ApiProperty({ enum: MVP_CHANNELS }) @IsIn(MVP_CHANNELS) channel: string;
  @ApiProperty() @IsString() @MaxLength(70000) caption: string;
}

export class CreatePostDto {
  @ApiProperty() @IsString() @MaxLength(300) title: string;
  @ApiProperty() @IsString() @MaxLength(70000) caption: string;
  @ApiProperty() @IsString() @MaxLength(60) category: string;
  @ApiProperty({ enum: MVP_CHANNELS, isArray: true }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(4) @IsIn(MVP_CHANNELS, { each: true }) channels: string[];
  @ApiPropertyOptional({ type: [VariantDto] }) @IsOptional() @IsArray() @ArrayMaxSize(4) @ValidateNested({ each: true }) @Type(() => VariantDto) variants?: VariantDto[];
  @ApiProperty({ type: [MediaDto] }) @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => MediaDto) media: MediaDto[];
  @ApiPropertyOptional() @IsOptional() @IsUrl({ protocols: ['https', 'http'], require_protocol: true }) link?: string;
  @ApiPropertyOptional({ description: 'Campaign this post belongs to' }) @IsOptional() @IsString() @MaxLength(60) campaignId?: string;
}

export class UpdatePostDto extends CreatePostDto {
  @ApiProperty() @IsInt() @Min(1) version: number;
}

export class VersionDto {
  @ApiProperty() @IsInt() @Min(1) version: number;
}

export class ScheduleDto extends VersionDto {
  @ApiProperty({ description: 'ISO date-time; omit or use now to publish immediately' }) @IsOptional() @IsDateString() scheduledAt?: string;
}

export class DecisionDto extends VersionDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) note?: string;
}

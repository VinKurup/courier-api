import { IsBoolean, IsOptional, IsString, MinLength } from 'class-validator';

export class EditHeartbeatDto {
  @IsString()
  @MinLength(1)
  subject!: string;

  @IsString()
  @MinLength(1)
  bodyText!: string;
}

export class SkipHeartbeatDto {
  @IsString()
  @IsOptional()
  reason?: string;
}

export class SetEnabledDto {
  @IsBoolean()
  enabled!: boolean;
}

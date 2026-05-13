import { IsString, IsNotEmpty, IsOptional } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class AgentChatDto {
  /** The user's message to the agent */
  @IsString()
  @IsNotEmpty()
  message: string;

  /** OpenRouter model ID (e.g. "anthropic/claude-sonnet-4") */
  @IsString()
  @IsNotEmpty()
  model: string;

  /** Session ID — every chat belongs to a menu's session. */
  @IsString()
  @IsNotEmpty()
  sessionId: string;

  /** Additional context to pass to the agent. */
  @ApiProperty({ required: false })
  @IsString()
  @IsOptional()
  context?: string;

  /** Agent type — use 'storefront' for the storefront design agent, 'promo' for the coupon/promo agent. */
  @ApiProperty({ required: false, enum: ['default', 'storefront', 'promo'] })
  @IsString()
  @IsOptional()
  agentType?: 'default' | 'storefront' | 'promo';
}

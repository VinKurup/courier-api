import { IsIn, IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class CreateFeedbackDto {
  /** Feedback type: bug report or feature request */
  @IsIn(['bug', 'feature_request'])
  type: 'bug' | 'feature_request';

  /** Short summary of the issue or request */
  @IsString()
  @IsNotEmpty()
  title: string;

  /** Detailed explanation */
  @IsString()
  @IsNotEmpty()
  description: string;

  /** What you were doing when this came up */
  @ApiProperty({ required: false })
  @IsString()
  @IsOptional()
  context?: string;

  /** Agent chat session ID (if submitted from an agent session) */
  @ApiProperty({ required: false })
  @IsString()
  @IsOptional()
  sessionId?: string;
}

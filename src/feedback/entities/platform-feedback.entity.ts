import { ApiProperty } from '@nestjs/swagger';

export class PlatformFeedback {
  /** Feedback ID */
  id: string;

  /** Feedback type */
  @ApiProperty({ enum: ['bug', 'feature_request'] })
  type: string;

  /** Short summary */
  title: string;

  /** Detailed explanation */
  description: string;

  /** What the agent/user was doing when this was submitted */
  @ApiProperty({ type: String, nullable: true, required: false })
  context: string | null;

  /** Organization that submitted the feedback */
  orgId: string;

  /** User who submitted (null if submitted by agent) */
  @ApiProperty({ type: String, nullable: true, required: false })
  userId: string | null;

  /** Agent chat session ID (null if submitted via REST) */
  @ApiProperty({ type: String, nullable: true, required: false })
  sessionId: string | null;

  /** Timestamp when the feedback was created */
  createdAt: Date;
}

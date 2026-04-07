export class ChatSession {
  /** Session ID */
  id: string;

  /** Auto-generated session name (first message preview + timestamp) */
  name: string;

  /** Organization this session belongs to */
  orgId: string;

  /** User who owns this session */
  userId: string;

  /** Total input tokens across all chat rounds */
  totalPromptTokens: number;

  /** Total output tokens across all chat rounds */
  totalCompletionTokens: number;

  /** Total cost in USD */
  totalCost: number;

  /** Total wall-clock ms */
  totalDurationMs: number;

  /** Number of agent loop iterations */
  iterationCount: number;

  /** Most recently used model */
  lastModel?: string;

  /** Timestamp when the session was last updated (last message activity) */
  updatedAt: Date;

  createdAt: Date;
}

import { ApiProperty } from '@nestjs/swagger';

/** Lightweight tool call metadata (stored in assistant message toolCalls JSON) */
export class ToolCallMeta {
  /** Tool call ID from the LLM response */
  id: string;

  /** MCP tool name (e.g. XcomSearch, CreateGraph) */
  name: string;

  /** Arguments passed to the tool */
  @ApiProperty({ type: Object })
  args: unknown;
}

export class ChatMessage {
  /** Message ID */
  id: string;

  /** Session this message belongs to */
  sessionId: string;

  /** Message role */
  @ApiProperty({ enum: ['user', 'assistant', 'tool'] })
  role: string;

  /** Message content */
  content: string;

  /** OpenRouter model ID used to generate this message (null for user messages) */
  @ApiProperty({ type: String, nullable: true, required: false })
  model: string | null;

  /** Tool calls requested in this assistant response (null if none) */
  @ApiProperty({ type: [ToolCallMeta], nullable: true, required: false })
  toolCalls: ToolCallMeta[] | null;

  /** For tool messages: the tool call ID this result corresponds to */
  @ApiProperty({ type: String, nullable: true, required: false })
  toolCallId: string | null;

  /** For tool messages: the tool name */
  @ApiProperty({ type: String, nullable: true, required: false })
  toolName: string | null;

  /** For tool messages: whether the tool call returned an error */
  @ApiProperty({ default: false })
  isError: boolean;

  /** Input tokens for this LLM call */
  promptTokens?: number;

  /** Output tokens for this LLM call */
  completionTokens?: number;

  /** Cost in USD from OpenRouter */
  cost?: number;

  /** Wall-clock ms for LLM call or tool execution */
  durationMs?: number;

  /** 0-indexed agent loop iteration */
  iteration?: number;

  /** User feedback: 1=up, -1=down, null=none */
  feedback?: number;

  /** Timestamp when the message was created */
  createdAt: Date;

  updatedAt: Date;
}

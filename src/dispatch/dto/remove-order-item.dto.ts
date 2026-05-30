import { IsString, MaxLength, MinLength } from 'class-validator';

export class RemoveOrderItemDto {
  /** Operator-supplied reason; required for the audit row. */
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  reason!: string;
}

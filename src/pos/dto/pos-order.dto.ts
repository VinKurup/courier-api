import { IsIn, IsInt, IsISO8601, IsNotEmpty, IsString, MaxLength, ValidateIf } from 'class-validator';

export const POS_STATUSES = ['accepted', 'rejected', 'preparing', 'ready', 'picked_up', 'cancelled'] as const;
export type PosStatus = (typeof POS_STATUSES)[number];

export class PosReceivedDto {
  @IsInt()
  version: number;
}

export class PosStatusDto {
  @IsIn(POS_STATUSES)
  status: PosStatus;

  /** Required with "accepted". */
  @ValidateIf((dto: PosStatusDto) => dto.status === 'accepted')
  @IsISO8601({ strict: true })
  pickupAt?: string;

  /** Required with "rejected" and "cancelled". Shown to the guest. */
  @ValidateIf((dto: PosStatusDto) => dto.status === 'rejected' || dto.status === 'cancelled')
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason?: string;
}

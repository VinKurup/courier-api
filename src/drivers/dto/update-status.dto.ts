import { IsEnum } from 'class-validator';
import { DriverStatus } from 'src/generated/prisma/client';

export class UpdateStatusDto {
  @IsEnum(DriverStatus)
  status: DriverStatus;
}

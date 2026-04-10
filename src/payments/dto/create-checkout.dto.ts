import { IsString, IsNotEmpty, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { CreateOrderDto } from 'src/dispatch/dto/create-order.dto';

export class CreateCheckoutDto {
  @ValidateNested()
  @Type(() => CreateOrderDto)
  order: CreateOrderDto;

  /** URL to redirect to after successful payment */
  @IsString()
  @IsNotEmpty()
  successUrl: string;

  /** URL to redirect to if the customer cancels checkout */
  @IsString()
  @IsNotEmpty()
  cancelUrl: string;
}

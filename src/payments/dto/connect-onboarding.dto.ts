import { IsString, IsNotEmpty } from 'class-validator';

export class ConnectOnboardingDto {
  /** URL Stripe redirects to if the link expires before the user completes onboarding */
  @IsString()
  @IsNotEmpty()
  refreshUrl: string;

  /** URL Stripe redirects to after the user completes (or exits) onboarding */
  @IsString()
  @IsNotEmpty()
  returnUrl: string;
}

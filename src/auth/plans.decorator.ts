import { SetMetadata } from '@nestjs/common';

export const PLANS_KEY = 'plans';
export const Plans = (...plans: string[]) => SetMetadata(PLANS_KEY, plans);

export const SKIP_PLAN_CHECK_KEY = 'skipPlanCheck';
export const SkipPlanCheck = () => SetMetadata(SKIP_PLAN_CHECK_KEY, true);

import { validateParsedLoyaltyDraft } from './loyalty-composer.service';

const MENU = { itemIds: new Set(['item_1', 'item_2']) };

describe('validateParsedLoyaltyDraft', () => {
  it('rejects a reward referencing an unknown menu item', () => {
    const res = validateParsedLoyaltyDraft(
      {
        earn_mode: 'PER_DOLLAR',
        earn_rate_points_per_dollar: 1,
        rewards: [{ name: 'Free X', menu_item_id: 'nope', point_cost: 100 }],
      },
      MENU,
    );
    expect('error' in res).toBe(true);
  });
  it('rejects a non-positive point cost', () => {
    const res = validateParsedLoyaltyDraft(
      {
        earn_mode: 'PER_DOLLAR',
        earn_rate_points_per_dollar: 1,
        rewards: [{ name: 'Free X', menu_item_id: 'item_1', point_cost: 0 }],
      },
      MENU,
    );
    expect('error' in res).toBe(true);
  });
  it('rejects an unknown earn mode', () => {
    const res = validateParsedLoyaltyDraft(
      { earn_mode: 'PER_VISIT', earn_rate_points_per_dollar: 1, rewards: [] },
      MENU,
    );
    expect('error' in res).toBe(true);
  });
  it('rejects a negative earn rate', () => {
    const res = validateParsedLoyaltyDraft(
      { earn_mode: 'PER_DOLLAR', earn_rate_points_per_dollar: -1, rewards: [] },
      MENU,
    );
    expect('error' in res).toBe(true);
  });
  it('passes a clean draft through', () => {
    const res = validateParsedLoyaltyDraft(
      {
        earn_mode: 'PER_DOLLAR',
        earn_rate_points_per_dollar: 2,
        rewards: [{ name: 'Free X', menu_item_id: 'item_2', point_cost: 100 }],
      },
      MENU,
    ) as Record<string, unknown>;
    expect(Array.isArray(res.rewards)).toBe(true);
  });
});

import { validateParsedDraft } from './coupon-composer.service';

const MENU = { itemIds: new Set(['item_1', 'item_2']), categoryIds: new Set(['cat_1']) };

describe('validateParsedDraft', () => {
  it('rejects a BOGO with no free item', () => {
    const res = validateParsedDraft({ discount_type: 'BOGO', discount_value: 100 }, MENU);
    expect('error' in res).toBe(true);
  });

  it('rejects item restrictions that reference an unknown menu item', () => {
    const res = validateParsedDraft(
      { discount_type: 'PERCENTAGE', discount_value: 20, item_restrictions: { menu_item_ids: ['nope'] } },
      MENU,
    );
    expect('error' in res).toBe(true);
  });

  it('clamps an out-of-range percentage', () => {
    const res = validateParsedDraft({ discount_type: 'PERCENTAGE', discount_value: 150 }, MENU) as any;
    expect(res.discount_value).toBe(100);
  });

  it('rejects a negative fixed amount', () => {
    const res = validateParsedDraft({ discount_type: 'FIXED_AMOUNT', discount_value: -500 }, MENU);
    expect('error' in res).toBe(true);
  });

  it('passes a clean percentage draft through unchanged', () => {
    const res = validateParsedDraft(
      { discount_type: 'PERCENTAGE', discount_value: 20, min_order_in_cents: 3000 },
      MENU,
    ) as any;
    expect(res.discount_value).toBe(20);
    expect(res.min_order_in_cents).toBe(3000);
  });

  it('rejects item restrictions that reference an unknown category', () => {
    const res = validateParsedDraft(
      { discount_type: 'PERCENTAGE', discount_value: 20, item_restrictions: { category_ids: ['cat_nope'] } },
      MENU,
    );
    expect('error' in res).toBe(true);
  });

  it('rejects an unparseable expiry date', () => {
    const res = validateParsedDraft(
      { discount_type: 'PERCENTAGE', discount_value: 20, expires_at: 'not-a-date' },
      MENU,
    );
    expect('error' in res).toBe(true);
  });
});

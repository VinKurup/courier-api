import 'reflect-metadata';
import { parsePosMenu } from './pos-menu.dto';

const named = (id: string) => ({ id, name: id });
const option = (id: string, preselected = false) => ({ ...named(id), price: 0, preselected });
const menu = () => ({
  taxRates: [{ ...named('gst'), percent: 14.975 }],
  groups: [named('soups')],
  optionGroups: [{ ...named('size'), min: 1, max: 1, options: [option('regular', true), option('large')] }],
  dishes: [{ ...named('pho'), groupId: 'soups', price: 1200, taxRateIds: ['gst'], optionGroupIds: ['size'] }],
});
const errors = (change: (m: ReturnType<typeof menu>) => unknown) => {
  const m = menu();
  change(m);
  return parsePosMenu(m).errors;
};

describe('parsePosMenu', () => {
  it('accepts a correct menu and drops unknown fields', () => {
    const result = parsePosMenu({ ...menu(), later: true });
    expect(result.errors).toEqual([]);
    expect(result.menu).toEqual(menu());
  });

  it('says where a value is missing or wrong', () => {
    const paths = errors((m) => {
      m.dishes[0].price = -1;
      m.optionGroups[0].options[1].price = 1.5;
      delete (m.groups[0] as { name?: string }).name;
      m.taxRates[0].percent = 5.12345;
    }).map((e) => e.path);
    expect(new Set(paths)).toEqual(
      new Set(['taxRates[0].percent', 'groups[0].name', 'optionGroups[0].options[1].price', 'dishes[0].price']),
    );
    for (const body of [undefined, null, [], 'x', { ...menu(), dishes: [null] }]) {
      expect(parsePosMenu(body).errors).not.toEqual([]);
    }
  });

  it('says which reference is wrong', () => {
    expect(errors((m) => (m.dishes[0].optionGroupIds = ['nope']))).toEqual([
      { path: 'dishes[0].optionGroupIds[0]', message: 'Option group nope is not in optionGroups' },
    ]);
    expect(errors((m) => (m.dishes[0].groupId = 'nope'))[0].path).toBe('dishes[0].groupId');
    expect(errors((m) => (m.dishes[0].taxRateIds = ['gst', 'nope']))[0].path).toBe('dishes[0].taxRateIds[1]');
    expect(errors((m) => m.dishes[0].taxRateIds.push('gst'))[0].path).toBe('dishes[0].taxRateIds[1]');
    expect(errors((m) => (m.dishes[0].taxRateIds = []))).toEqual([]);
    expect(errors((m) => m.dishes[0].optionGroupIds.push('size'))[0].path).toBe('dishes[0].optionGroupIds[1]');
  });

  it('refuses repeated ids, choices a guest cannot make, and an empty menu', () => {
    expect(errors((m) => m.dishes.push(m.dishes[0]))[0].path).toBe('dishes[1].id');
    // Option ids are unique in the whole menu, not just in their group.
    expect(errors((m) => m.optionGroups.push({ ...m.optionGroups[0], id: 'other' }))[0].path).toBe(
      'optionGroups[1].options[0].id',
    );
    expect(errors((m) => (m.optionGroups[0].min = 2))[0].message).toBe('min is higher than max');
    expect(errors((m) => (m.optionGroups[0].options[1].preselected = true))[0].path).toBe('optionGroups[0].options');
    expect(errors((m) => (m.dishes = []))).toEqual([{ path: 'dishes', message: 'The menu has no dishes' }]);
  });
});

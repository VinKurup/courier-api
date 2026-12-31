import { plainToInstance, Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
  validateSync,
  type ValidationError,
} from 'class-validator';

const MAX_INT = 2_147_483_647;

class PosNamed {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  id: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  name: string;
}

class PosTaxRate extends PosNamed {
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(100)
  percent: number;
}

class PosOption extends PosNamed {
  @IsInt()
  @Min(0)
  @Max(MAX_INT)
  price: number;

  @IsBoolean()
  preselected: boolean;
}

class PosOptionGroup extends PosNamed {
  @IsInt()
  @Min(0)
  @Max(MAX_INT)
  min: number;

  @IsInt()
  @Min(1)
  @Max(MAX_INT)
  max: number;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PosOption)
  options: PosOption[];
}

class PosDish extends PosNamed {
  @IsString()
  groupId: string;

  @IsInt()
  @Min(0)
  @Max(MAX_INT)
  price: number;

  @IsArray()
  @IsString({ each: true })
  taxRateIds: string[];

  @IsArray()
  @IsString({ each: true })
  optionGroupIds: string[];
}

/** A whole menu, as documented for `PUT /pos/menu`. */
export class PosMenuDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PosTaxRate)
  taxRates: PosTaxRate[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PosNamed)
  groups: PosNamed[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PosOptionGroup)
  optionGroups: PosOptionGroup[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PosDish)
  dishes: PosDish[];
}

export interface PosMenuError {
  /** Where it is, such as `dishes[2].optionGroupIds[0]`. */
  path: string;
  message: string;
}

/** Checks the whole menu and lists everything that is wrong with it. */
export function parsePosMenu(body: unknown): { menu: PosMenuDto; errors: PosMenuError[] } {
  const isObject = typeof body === 'object' && body !== null && !Array.isArray(body);
  const menu = plainToInstance(PosMenuDto, isObject ? body : {});
  // whitelist drops fields we don't know.
  const errors = flatten(validateSync(menu, { whitelist: true }));
  // References can only be checked once the menu has the right shape.
  return { menu, errors: errors.length > 0 ? errors : checkReferences(menu) };
}

function flatten(errors: ValidationError[], parent = ''): PosMenuError[] {
  return errors.flatMap((e) => {
    const path = /^\d+$/.test(e.property)
      ? `${parent}[${e.property}]`
      : parent
        ? `${parent}.${e.property}`
        : e.property;
    return [
      ...Object.values(e.constraints ?? {}).map((message) => ({ path, message })),
      ...flatten(e.children ?? [], path),
    ];
  });
}

function checkReferences(menu: PosMenuDto): PosMenuError[] {
  const errors: PosMenuError[] = [];
  const add = (path: string, message: string) => errors.push({ path, message });
  const uniqueIds = (rows: { id: string; path: string }[]) => {
    const seen = new Set<string>();
    for (const { id, path } of rows) {
      if (seen.has(id)) add(`${path}.id`, `${id} is used more than once`);
      seen.add(id);
    }
    return seen;
  };
  const ids = (list: 'taxRates' | 'groups' | 'optionGroups' | 'dishes') =>
    uniqueIds(menu[list].map(({ id }, i) => ({ id, path: `${list}[${i}]` })));

  const taxRateIds = ids('taxRates');
  const groupIds = ids('groups');
  const optionGroupIds = ids('optionGroups');
  ids('dishes');
  uniqueIds(
    menu.optionGroups.flatMap((g, i) =>
      g.options.map(({ id }, j) => ({ id, path: `optionGroups[${i}].options[${j}]` })),
    ),
  );

  menu.optionGroups.forEach((group, i) => {
    const path = `optionGroups[${i}]`;
    if (group.min > group.max) add(`${path}.min`, 'min is higher than max');
    if (group.min > group.options.length) add(`${path}.min`, 'min is higher than the number of options');
    if (group.options.filter((o) => o.preselected).length > group.max) {
      add(`${path}.options`, 'More options are preselected than max allows');
    }
  });

  if (menu.dishes.length === 0) add('dishes', 'The menu has no dishes');
  menu.dishes.forEach((dish, i) => {
    const path = `dishes[${i}]`;
    if (!groupIds.has(dish.groupId)) add(`${path}.groupId`, `Group ${dish.groupId} is not in groups`);
    dish.taxRateIds.forEach((id, j) => {
      const at = `${path}.taxRateIds[${j}]`;
      if (!taxRateIds.has(id)) add(at, `Tax rate ${id} is not in taxRates`);
      if (dish.taxRateIds.indexOf(id) !== j) add(at, `Tax rate ${id} is listed twice`);
    });
    dish.optionGroupIds.forEach((id, j) => {
      const at = `${path}.optionGroupIds[${j}]`;
      if (!optionGroupIds.has(id)) add(at, `Option group ${id} is not in optionGroups`);
      if (dish.optionGroupIds.indexOf(id) !== j) add(at, `Option group ${id} is listed twice`);
    });
  });
  return errors;
}

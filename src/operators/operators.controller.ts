import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  NotFoundException,
} from '@nestjs/common';
import { OperatorsService } from './operators.service';
import { CreateOperatorDto } from './dto/create-operator.dto';
import { UpdateOperatorDto } from './dto/update-operator.dto';
import { FindOperatorsDto } from './dto/find-operators.dto';
import { Operator, PaginatedOperators } from './entities/operator.entity';
import { Tags } from 'src/auth/tags.decorator';

import { Prisma } from 'src/generated/prisma/client';
import { OperatorTag } from 'src/generated/prisma/enums';

const SORT_FIELDS = new Set(['createdAt', 'updatedAt']);

function buildOperatorsWhere(
  _search: string | undefined,
  tagsParam: string | undefined,
): Prisma.OperatorWhereInput | undefined {
  const tags = tagsParam
    ?.split(',')
    .map((t) => t.trim())
    .filter((t): t is OperatorTag => Object.values(OperatorTag).includes(t as OperatorTag));
  return tags?.length ? { tags: { hasSome: tags } } : undefined;
}

function buildOperatorsOrderBy(
  sortParam: string | undefined,
): Prisma.OperatorOrderByWithRelationInput | Prisma.OperatorOrderByWithRelationInput[] {
  if (!sortParam?.trim()) return { createdAt: 'desc' };
  const orderBy = sortParam
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .flatMap((part) => {
      const desc = part.startsWith('-');
      const field = desc ? part.slice(1) : part;
      return SORT_FIELDS.has(field) ? [{ [field]: desc ? 'desc' : 'asc' }] : [];
    }) as Prisma.OperatorOrderByWithRelationInput[];
  if (orderBy.length === 0) return { createdAt: 'desc' };
  return orderBy.length === 1 ? orderBy[0] : orderBy;
}

@Controller('operators')
@Tags('power')
export class OperatorsController {
  constructor(private readonly operatorsService: OperatorsService) {}

  /**
   * Create a new operator
   * @roles org:admin only
   */
  @Post()
  create(@Body() createOperatorDto: CreateOperatorDto): Promise<Operator> {
    return this.operatorsService.create(createOperatorDto);
  }

  /** Get all operators */
  @Get()
  findAll(@Query() query: FindOperatorsDto): Promise<PaginatedOperators> {
    const { skip, take, cursor, search, tags, sort } = query;
    const where = buildOperatorsWhere(search, tags);
    const orderBy = buildOperatorsOrderBy(sort);
    return this.operatorsService.findAll({
      skip: skip ? +skip : undefined,
      take: take ? +take : undefined,
      cursor: cursor ? { id: cursor } : undefined,
      where,
      orderBy,
    });
  }

  /** Get a single operator by ID */
  @Get(':id')
  async findOne(@Param('id') id: string): Promise<Operator> {
    const operator = await this.operatorsService.findOne({ id });
    if (!operator) {
      throw new NotFoundException(`Operator with id ${id} not found`);
    }
    return operator;
  }

  /**
   * Update an operator by ID
   * @roles org:admin only
   */
  @Patch(':id')
  update(@Param('id') id: string, @Body() updateOperatorDto: UpdateOperatorDto): Promise<Operator> {
    return this.operatorsService.update({
      where: { id },
      data: updateOperatorDto,
    });
  }

  /**
   * Delete an operator by ID
   * @roles org:admin only
   */
  @Delete(':id')
  remove(@Param('id') id: string): Promise<Operator> {
    return this.operatorsService.remove({ id });
  }
}

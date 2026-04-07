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
import { UsersService } from './users.service';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { FindUsersDto } from './dto/find-users.dto';
import { User, PaginatedUsers } from './entities/user.entity';
import { Tags } from 'src/auth/tags.decorator';

import { Prisma } from 'src/generated/prisma/client';
import { UserTag } from 'src/generated/prisma/enums';

const SORT_FIELDS = new Set(['createdAt', 'updatedAt']);

function buildUsersWhere(_search: string | undefined, tagsParam: string | undefined): Prisma.UserWhereInput | undefined {
  const tags = tagsParam
    ?.split(',')
    .map((t) => t.trim())
    .filter((t): t is UserTag => Object.values(UserTag).includes(t as UserTag));
  return tags?.length ? { tags: { hasSome: tags } } : undefined;
}

function buildUsersOrderBy(
  sortParam: string | undefined,
): Prisma.UserOrderByWithRelationInput | Prisma.UserOrderByWithRelationInput[] {
  if (!sortParam?.trim()) return { createdAt: 'desc' };
  const orderBy = sortParam
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .flatMap((part) => {
      const desc = part.startsWith('-');
      const field = desc ? part.slice(1) : part;
      return SORT_FIELDS.has(field) ? [{ [field]: desc ? 'desc' : 'asc' }] : [];
    }) as Prisma.UserOrderByWithRelationInput[];
  if (orderBy.length === 0) return { createdAt: 'desc' };
  return orderBy.length === 1 ? orderBy[0] : orderBy;
}

@Controller('users')
@Tags('power')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  /**
   * Create a new user
   * @roles org:admin only
   */
  @Post()
  create(@Body() createUserDto: CreateUserDto): Promise<User> {
    return this.usersService.create(createUserDto);
  }

  /** Get all users */
  @Get()
  findAll(@Query() query: FindUsersDto): Promise<PaginatedUsers> {
    const { skip, take, cursor, search, tags, sort } = query;
    const where = buildUsersWhere(search, tags);
    const orderBy = buildUsersOrderBy(sort);
    return this.usersService.findAll({
      skip: skip ? +skip : undefined,
      take: take ? +take : undefined,
      cursor: cursor ? { id: cursor } : undefined,
      where,
      orderBy,
    });
  }

  /** Get a single user by ID */
  @Get(':id')
  async findOne(@Param('id') id: string): Promise<User> {
    const user = await this.usersService.findOne({ id });
    if (!user) {
      throw new NotFoundException(`User with id ${id} not found`);
    }
    return user;
  }

  /**
   * Update a user by ID
   * @roles org:admin only
   */
  @Patch(':id')
  update(@Param('id') id: string, @Body() updateUserDto: UpdateUserDto): Promise<User> {
    return this.usersService.update({
      where: { id },
      data: updateUserDto,
    });
  }

  /**
   * Delete a user by ID
   * @roles org:admin only
   */
  @Delete(':id')
  remove(@Param('id') id: string): Promise<User> {
    return this.usersService.remove({ id });
  }
}

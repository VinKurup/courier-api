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
import { OrganizationsService } from './organizations.service';
import { CreateOrganizationDto } from './dto/create-organization.dto';
import { UpdateOrganizationDto } from './dto/update-organization.dto';
import { FindOrganizationsDto } from './dto/find-organizations.dto';
import { Organization, PaginatedOrganizations } from './entities/organization.entity';
import { Tags } from 'src/auth/tags.decorator';
import { Prisma } from 'src/generated/prisma/client';
import { RestaurantsService } from 'src/restaurants/restaurants.service';
import { CreateRestaurantDto } from 'src/restaurants/dto/create-restaurant.dto';

const SORT_FIELDS = new Set(['createdAt', 'updatedAt']);

function buildOrganizationsOrderBy(
  sortParam: string | undefined,
): Prisma.OrganizationOrderByWithRelationInput | Prisma.OrganizationOrderByWithRelationInput[] {
  if (!sortParam?.trim()) return { createdAt: 'desc' };
  const orderBy = sortParam
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .flatMap((part) => {
      const desc = part.startsWith('-');
      const field = desc ? part.slice(1) : part;
      return SORT_FIELDS.has(field) ? [{ [field]: desc ? 'desc' : 'asc' }] : [];
    }) as Prisma.OrganizationOrderByWithRelationInput[];
  if (orderBy.length === 0) return { createdAt: 'desc' };
  return orderBy.length === 1 ? orderBy[0] : orderBy;
}

@Controller('organizations')
@Tags('power')
export class OrganizationsController {
  constructor(
    private readonly organizationsService: OrganizationsService,
    private readonly restaurantsService: RestaurantsService,
  ) {}

  /**
   * Create a new organization
   * @roles org:admin only
   */
  @Post()
  create(@Body() createOrganizationDto: CreateOrganizationDto): Promise<Organization> {
    return this.organizationsService.create(createOrganizationDto);
  }

  /** Get all organizations */
  @Get()
  findAll(@Query() query: FindOrganizationsDto): Promise<PaginatedOrganizations> {
    const { skip, take, cursor, sort } = query;
    const orderBy = buildOrganizationsOrderBy(sort);
    return this.organizationsService.findAll({
      skip: skip ? +skip : undefined,
      take: take ? +take : undefined,
      cursor: cursor ? { id: cursor } : undefined,
      orderBy,
    });
  }

  /** Get a single organization by ID */
  @Get(':id')
  async findOne(@Param('id') id: string): Promise<Organization> {
    const org = await this.organizationsService.findOne({ id });
    if (!org) {
      throw new NotFoundException(`Organization with id ${id} not found`);
    }
    return org;
  }

  /**
   * Update an organization by ID
   * @roles org:admin only
   */
  @Patch(':id')
  update(@Param('id') id: string, @Body() updateOrganizationDto: UpdateOrganizationDto): Promise<Organization> {
    return this.organizationsService.update({
      where: { id },
      data: updateOrganizationDto,
    });
  }

  /**
   * Delete an organization by ID
   * @roles org:admin only
   */
  @Delete(':id')
  remove(@Param('id') id: string): Promise<Organization> {
    return this.organizationsService.remove({ id });
  }

  /** List restaurants for an organization (power-only — bypasses org-context check) */
  @Get(':id/restaurants')
  async findRestaurants(@Param('id') id: string) {
    const org = await this.organizationsService.findOne({ id });
    if (!org) throw new NotFoundException(`Organization with id ${id} not found`);
    return this.restaurantsService.findAll(id);
  }

  /** Provision a restaurant for an organization (power-only — bypasses org-context check) */
  @Post(':id/restaurants')
  async createRestaurant(@Param('id') id: string, @Body() dto: CreateRestaurantDto) {
    const org = await this.organizationsService.findOne({ id });
    if (!org) throw new NotFoundException(`Organization with id ${id} not found`);
    const restaurant = await this.restaurantsService.create({ ...dto, organizationId: id });
    await this.restaurantsService.ensureStorefront(id, restaurant.name);
    return restaurant;
  }
}

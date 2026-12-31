import { Controller, Get, Post, Body, Patch, Param, Put, Query, Delete, Req, NotFoundException } from '@nestjs/common';
import type { Request } from 'express';
import { Public } from 'src/auth/public.decorator';
import { Roles } from 'src/auth/roles.decorator';
import { RestaurantsService } from './restaurants.service';
import { RestaurantAvailabilityService } from './restaurant-availability.service';
import { CreateRestaurantDto } from './dto/create-restaurant.dto';
import { UpdateRestaurantDto } from './dto/update-restaurant.dto';
import { CreateOperatingExceptionDto, SetOperatingHoursDto } from './dto/operating-hours.dto';

@Controller('restaurants')
export class RestaurantsController {
  constructor(
    private readonly restaurantsService: RestaurantsService,
    private readonly availabilityService: RestaurantAvailabilityService,
  ) {}

  /** Public: list all active restaurants */
  @Get('public')
  @Public()
  findAllPublic() {
    return this.restaurantsService.findAllActive();
  }

  /** Public: get a single restaurant */
  @Get('public/:id')
  @Public()
  async findOnePublic(@Param('id') id: string) {
    const restaurant = await this.restaurantsService.findByIdPublic(id);
    if (!restaurant) throw new NotFoundException();
    return restaurant;
  }

  /** Public: get menu categories + items for a restaurant */
  @Get('public/:id/menu')
  @Public()
  async getPublicMenu(@Param('id') id: string) {
    const restaurant = await this.restaurantsService.findByIdPublic(id);
    if (!restaurant) throw new NotFoundException();
    return this.restaurantsService.getMenuCategories(id);
  }

  /** Public: get a restaurant by slug (includes storefront/brand data) */
  @Get('public/by-slug/:slug')
  @Public()
  async findBySlug(@Param('slug') slug: string) {
    const restaurant = await this.restaurantsService.findBySlugPublic(slug);
    if (!restaurant) throw new NotFoundException();
    return restaurant;
  }

  /** Public: get menu for a restaurant by slug */
  @Get('public/by-slug/:slug/menu')
  @Public()
  async getMenuBySlug(@Param('slug') slug: string) {
    const restaurant = await this.restaurantsService.findBySlugPublic(slug);
    if (!restaurant) throw new NotFoundException();
    return this.restaurantsService.getMenuCategories(restaurant.id);
  }

  /**
   * Public: is the restaurant currently accepting orders? The storefront
   * checks this to decide whether to show the order CTA / allow the order
   * drawer to open. Combines weekly OperatingHour rows with date-specific
   * OperatingException overrides, in the restaurant's timezone.
   */
  @Get('public/:id/is-open')
  @Public()
  async isOpenPublic(@Param('id') id: string) {
    const restaurant = await this.restaurantsService.findByIdPublic(id);
    if (!restaurant) throw new NotFoundException();
    const [open, outOfStock] = await Promise.all([
      this.availabilityService.isOpenAt(id),
      this.restaurantsService.getOutOfStock(id),
    ]);
    // Here and not in the menu, because the menu is cached and this is polled.
    return { ...open, outOfStock };
  }

  /**
   * Create a Restaurant. Also ensures a Storefront row exists for the org so
   * later flows (storefront design, custom domains) can upsert without
   * worrying about the Restaurant↔Storefront ordering. Defaults lat/lng to
   * Edmonton city center for the pilot — see CreateRestaurantDto.
   */
  @Post()
  @Roles('org:admin')
  async create(@Req() req: Request, @Body() dto: CreateRestaurantDto) {
    const orgId = req.organization!.id;
    const restaurant = await this.restaurantsService.create({
      ...dto,
      lat: dto.lat ?? 53.5461,
      lng: dto.lng ?? -113.4938,
      // Pilot defaults: delivery on, accept passthrough courier pricing.
      deliveryEnabled: dto.deliveryEnabled ?? true,
      organizationId: orgId,
    });
    await this.restaurantsService.ensureStorefront(orgId, restaurant.name);
    return restaurant;
  }

  @Get()
  findAll(@Req() req: Request) {
    return this.restaurantsService.findAll(req.organization!.id);
  }

  @Get(':id')
  async findOne(@Req() req: Request, @Param('id') id: string) {
    const restaurant = await this.restaurantsService.findOne(id, req.organization!.id);
    if (!restaurant) throw new NotFoundException();
    return restaurant;
  }

  @Patch(':id/categories/reorder')
  @Roles('org:admin')
  reorderCategories(@Req() req: Request, @Param('id') restaurantId: string, @Body() dto: { categoryIds: string[] }) {
    return this.restaurantsService.reorderCategories(restaurantId, req.organization!.id, dto.categoryIds);
  }

  @Patch('categories/:categoryId/items/reorder')
  @Roles('org:admin')
  reorderCategoryItems(
    @Req() req: Request,
    @Param('categoryId') categoryId: string,
    @Body() dto: { itemIds: string[] },
  ) {
    return this.restaurantsService.reorderCategoryItems(categoryId, req.organization!.id, dto.itemIds);
  }

  @Patch('menu-items/:itemId/status')
  updateMenuItemStatus(
    @Req() req: Request,
    @Param('itemId') itemId: string,
    @Body() dto: { status: 'ACTIVE' | 'OUT_OF_STOCK' },
  ) {
    return this.restaurantsService.updateMenuItemStatus(itemId, req.organization!.id, dto.status);
  }

  @Patch(':id')
  @Roles('org:admin')
  update(@Req() req: Request, @Param('id') id: string, @Body() dto: UpdateRestaurantDto) {
    return this.restaurantsService.update(id, req.organization!.id, dto);
  }

  @Delete(':id')
  @Roles('org:admin')
  remove(@Req() req: Request, @Param('id') id: string) {
    return this.restaurantsService.remove(id, req.organization!.id);
  }

  // ─── Operating hours (weekly) ───────────────────────────────────────────

  @Get(':id/operating-hours')
  listOperatingHours(@Req() req: Request, @Param('id') id: string) {
    return this.restaurantsService.listOperatingHours(id, req.organization!.id);
  }

  /** Bulk-replace weekly hours. Empty array = closed every day. */
  @Put(':id/operating-hours')
  @Roles('org:admin')
  setOperatingHours(@Req() req: Request, @Param('id') id: string, @Body() dto: SetOperatingHoursDto) {
    return this.restaurantsService.setOperatingHours(id, req.organization!.id, dto.hours);
  }

  // ─── Operating exceptions (holidays / overrides) ────────────────────────

  @Get(':id/operating-exceptions')
  listOperatingExceptions(
    @Req() req: Request,
    @Param('id') id: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.restaurantsService.listOperatingExceptions(id, req.organization!.id, from, to);
  }

  @Post(':id/operating-exceptions')
  @Roles('org:admin')
  createOperatingException(@Req() req: Request, @Param('id') id: string, @Body() dto: CreateOperatingExceptionDto) {
    return this.restaurantsService.createOperatingException(id, req.organization!.id, dto);
  }

  @Delete(':id/operating-exceptions/:exceptionId')
  @Roles('org:admin')
  deleteOperatingException(@Req() req: Request, @Param('id') id: string, @Param('exceptionId') exceptionId: string) {
    return this.restaurantsService.deleteOperatingException(id, req.organization!.id, exceptionId);
  }
}

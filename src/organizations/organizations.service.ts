import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma, Organization } from 'src/generated/prisma/client';

@Injectable()
export class OrganizationsService {
  constructor(private prisma: PrismaService) {}

  async create(data: Prisma.OrganizationCreateInput): Promise<Organization> {
    return this.prisma.organization.create({ data });
  }

  async findAll(params: {
    skip?: number;
    take?: number;
    cursor?: Prisma.OrganizationWhereUniqueInput;
    where?: Prisma.OrganizationWhereInput;
    orderBy?: Prisma.OrganizationOrderByWithRelationInput | Prisma.OrganizationOrderByWithRelationInput[];
  }): Promise<{ data: Organization[]; rowCount: number }> {
    const { skip, take, cursor, where, orderBy } = params;
    const [data, rowCount] = await Promise.all([
      this.prisma.organization.findMany({
        skip,
        take,
        cursor,
        where,
        orderBy,
      }),
      this.prisma.organization.count({ where }),
    ]);
    return { data, rowCount };
  }

  async findOne(where: Prisma.OrganizationWhereUniqueInput): Promise<Organization | null> {
    return this.prisma.organization.findUnique({ where });
  }

  async update(params: {
    where: Prisma.OrganizationWhereUniqueInput;
    data: Prisma.OrganizationUpdateInput;
  }): Promise<Organization> {
    const { where, data } = params;
    return this.prisma.organization.update({ data, where });
  }

  async remove(where: Prisma.OrganizationWhereUniqueInput): Promise<Organization> {
    return this.prisma.organization.delete({ where });
  }

}

import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma, Operator } from 'src/generated/prisma/client';

@Injectable()
export class OperatorsService {
  constructor(private prisma: PrismaService) {}

  async create(data: Prisma.OperatorCreateInput): Promise<Operator> {
    return this.prisma.operator.create({
      data,
    });
  }

  async findAll(params: {
    skip?: number;
    take?: number;
    cursor?: Prisma.OperatorWhereUniqueInput;
    where?: Prisma.OperatorWhereInput;
    orderBy?: Prisma.OperatorOrderByWithRelationInput | Prisma.OperatorOrderByWithRelationInput[];
  }): Promise<{ data: Operator[]; rowCount: number }> {
    const { skip, take, cursor, where, orderBy } = params;
    const [data, rowCount] = await Promise.all([
      this.prisma.operator.findMany({
        skip,
        take,
        cursor,
        where,
        orderBy,
      }),
      this.prisma.operator.count({ where }),
    ]);
    return { data, rowCount };
  }

  async findOne(operatorWhereUniqueInput: Prisma.OperatorWhereUniqueInput): Promise<Operator | null> {
    return this.prisma.operator.findUnique({
      where: operatorWhereUniqueInput,
    });
  }

  async update(params: {
    where: Prisma.OperatorWhereUniqueInput;
    data: Prisma.OperatorUpdateInput;
  }): Promise<Operator> {
    const { where, data } = params;
    return this.prisma.operator.update({
      data,
      where,
    });
  }

  async remove(where: Prisma.OperatorWhereUniqueInput): Promise<Operator> {
    return this.prisma.operator.delete({
      where,
    });
  }
}

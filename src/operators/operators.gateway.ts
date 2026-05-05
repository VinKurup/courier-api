import { WebSocketGateway, SubscribeMessage, MessageBody } from '@nestjs/websockets';
import { OperatorsService } from './operators.service';
import { CreateOperatorDto } from './dto/create-operator.dto';
import { UpdateOperatorDto } from './dto/update-operator.dto';
import { OperatorTag } from 'src/generated/prisma/enums';

@WebSocketGateway()
export class OperatorsGateway {
  constructor(private readonly operatorsService: OperatorsService) {}

  @SubscribeMessage('createOperator')
  create(@MessageBody() createOperatorDto: CreateOperatorDto) {
    return this.operatorsService.create(createOperatorDto);
  }

  @SubscribeMessage('findAllOperators')
  findAll(
    @MessageBody()
    params: {
      skip?: number;
      take?: number;
      cursor?: string;
      search?: string;
      tags?: string;
      sort?: string;
    },
  ) {
    const { skip, take, cursor, search, tags, sort } = params ?? {};
    return this.operatorsService.findAll({
      skip,
      take,
      cursor: cursor ? { id: cursor } : undefined,
      where: this.buildWhere(search, tags),
      orderBy: sort ? { createdAt: 'desc' } : { createdAt: 'desc' },
    });
  }

  @SubscribeMessage('findOneOperator')
  async findOne(@MessageBody() data: { id: string }) {
    return this.operatorsService.findOne({ id: data.id });
  }

  @SubscribeMessage('updateOperator')
  update(@MessageBody() data: { id: string } & UpdateOperatorDto) {
    const { id, ...updateData } = data;
    return this.operatorsService.update({
      where: { id },
      data: updateData,
    });
  }

  @SubscribeMessage('removeOperator')
  remove(@MessageBody() data: { id: string }) {
    return this.operatorsService.remove({ id: data.id });
  }

  private buildWhere(_search?: string, tagsParam?: string) {
    if (!tagsParam) return undefined;
    const tags = tagsParam
      .split(',')
      .map((t) => t.trim())
      .filter((t): t is OperatorTag => Object.values(OperatorTag).includes(t as OperatorTag));
    return tags.length ? { tags: { hasSome: tags } } : undefined;
  }
}

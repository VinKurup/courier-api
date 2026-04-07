import { WebSocketGateway, SubscribeMessage, MessageBody } from '@nestjs/websockets';
import { UsersService } from './users.service';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UserTag } from 'src/generated/prisma/enums';

@WebSocketGateway()
export class UsersGateway {
  constructor(private readonly usersService: UsersService) {}

  @SubscribeMessage('createUser')
  create(@MessageBody() createUserDto: CreateUserDto) {
    return this.usersService.create(createUserDto);
  }

  @SubscribeMessage('findAllUsers')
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
    return this.usersService.findAll({
      skip,
      take,
      cursor: cursor ? { id: cursor } : undefined,
      where: this.buildWhere(search, tags),
      orderBy: sort ? { createdAt: 'desc' } : { createdAt: 'desc' },
    });
  }

  @SubscribeMessage('findOneUser')
  async findOne(@MessageBody() data: { id: string }) {
    return this.usersService.findOne({ id: data.id });
  }

  @SubscribeMessage('updateUser')
  update(@MessageBody() data: { id: string } & UpdateUserDto) {
    const { id, ...updateData } = data;
    return this.usersService.update({
      where: { id },
      data: updateData,
    });
  }

  @SubscribeMessage('removeUser')
  remove(@MessageBody() data: { id: string }) {
    return this.usersService.remove({ id: data.id });
  }

  private buildWhere(_search?: string, tagsParam?: string) {
    if (!tagsParam) return undefined;
    const tags = tagsParam
      .split(',')
      .map((t) => t.trim())
      .filter((t): t is UserTag => Object.values(UserTag).includes(t as UserTag));
    return tags.length ? { tags: { hasSome: tags } } : undefined;
  }
}

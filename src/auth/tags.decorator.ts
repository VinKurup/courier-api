import { SetMetadata } from '@nestjs/common';

export const TAGS_KEY = 'tags';
export const Tags = (...tags: string[]) => SetMetadata(TAGS_KEY, tags);

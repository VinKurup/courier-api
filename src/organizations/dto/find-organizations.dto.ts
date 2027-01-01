import { IsOptional } from 'class-validator';

export class FindOrganizationsDto {
  /** Number of records to skip */
  @IsOptional()
  skip?: string;

  /** Number of records to take */
  @IsOptional()
  take?: string;

  /** Cursor for pagination (organization ID) */
  @IsOptional()
  cursor?: string;

  /** Search by name */
  @IsOptional()
  search?: string;

  /**
   * Multi-sort: prefix with - for desc.
   * @example name,-createdAt
   */
  @IsOptional()
  sort?: string;
}

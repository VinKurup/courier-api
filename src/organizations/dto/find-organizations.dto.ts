export class FindOrganizationsDto {
  /** Number of records to skip */
  skip?: string;

  /** Number of records to take */
  take?: string;

  /** Cursor for pagination (organization ID) */
  cursor?: string;

  /** Search by name */
  search?: string;

  /**
   * Multi-sort: prefix with - for desc.
   * @example name,-createdAt
   */
  sort?: string;
}

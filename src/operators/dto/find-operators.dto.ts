export class FindOperatorsDto {
  /** Number of records to skip */
  skip?: string;

  /** Number of records to take */
  take?: string;

  /** Cursor for pagination (operator ID) */
  cursor?: string;

  /** Search by name or email */
  search?: string;

  /**
   * Filter by tags. Comma-separated.
   * @example DEFAULT,POWER
   */
  tags?: string;

  /**
   * Multi-sort: prefix with - for desc.
   * @example name,-createdAt
   */
  sort?: string;
}

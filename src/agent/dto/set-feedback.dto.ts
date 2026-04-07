import { IsIn } from 'class-validator';

export class SetFeedbackDto {
  /** User feedback: 1=thumbs up, -1=thumbs down, null=clear */
  @IsIn([1, -1, null])
  feedback: 1 | -1 | null;
}

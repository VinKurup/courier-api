import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { Public } from 'src/auth/public.decorator';
import { ContentIntakeService } from './content-intake.service';

/** Public, token-authed owner intake. The HMAC token is the auth; no login. */
@Controller('content/intake')
export class ContentIntakeController {
  constructor(private readonly intake: ContentIntakeService) {}

  @Get()
  @Public()
  getState(@Query('token') token: string) {
    return this.intake.getState(token);
  }

  @Post('upload-intent')
  @Public()
  createUploadIntent(@Query('token') token: string, @Body() body: { requestId: string; mimeType: string; sizeBytes: number }) {
    return this.intake.createUploadIntent(token, body);
  }

  @Post('complete')
  @Public()
  completeUpload(
    @Query('token') token: string,
    @Body() body: { requestId: string; path: string; durationSeconds: number; width?: number; height?: number; mimeType: string },
  ) {
    return this.intake.completeUpload(token, body);
  }

  @Post('done')
  @Public()
  finish(@Query('token') token: string) {
    return this.intake.finish(token);
  }
}

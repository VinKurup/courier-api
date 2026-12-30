import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import type { Response } from 'express';

const CODE_BY_STATUS: Record<number, string> = {
  400: 'invalid_request',
  401: 'invalid_key',
  404: 'order_not_found',
  429: 'too_many_requests',
};

/** Gives every POS error the documented { statusCode, code, message } shape, plus `errors` for a menu. */
@Catch(HttpException)
export class PosExceptionFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost) {
    const statusCode = exception.getStatus();
    const body = exception.getResponse() as string | { code?: string; message?: string | string[]; errors?: unknown };
    const { code, message, errors } =
      typeof body === 'string' ? { code: undefined, message: body, errors: undefined } : body;
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(statusCode)
      .json({
        statusCode,
        code: code ?? CODE_BY_STATUS[statusCode],
        message: Array.isArray(message) ? message.join('; ') : message,
        errors,
      });
  }
}

import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger
} from '@nestjs/common';
import type { Response } from 'express';

/**
 * Maps PostgreSQL SQLSTATE error codes to clean HTTP responses so that a
 * constraint violation surfaces as a 4xx instead of a raw 500 that leaks
 * database internals (table/column/constraint names, SQL fragments).
 *
 * Nest `HttpException`s (ForbiddenException, NotFoundException, ...) are passed
 * through unchanged so existing status codes and bodies are preserved.
 */
const PG_STATUS_MAP: Record<string, { status: number; message: string }> = {
  // unique_violation
  '23505': {
    status: HttpStatus.CONFLICT,
    message: 'The operation conflicts with an existing record (uniqueness constraint).'
  },
  // foreign_key_violation
  '23503': {
    status: HttpStatus.CONFLICT,
    message: 'A referenced record is missing or is still in use.'
  },
  // check_violation
  '23514': {
    status: HttpStatus.BAD_REQUEST,
    message: 'The request violates a database validation constraint.'
  },
  // not_null_violation
  '23502': {
    status: HttpStatus.BAD_REQUEST,
    message: 'A required field is missing.'
  },
  // invalid_text_representation (e.g. malformed UUID / enum)
  '22P02': {
    status: HttpStatus.BAD_REQUEST,
    message: 'The request contains a malformed value.'
  }
};

@Catch()
export class PostgresExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('PostgresExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();

    // Preserve explicit Nest HTTP exceptions (authz, validation, not-found, ...).
    if (exception instanceof HttpException) {
      response.status(exception.getStatus()).json(exception.getResponse());
      return;
    }

    const code = (exception as { code?: unknown }).code;
    if (typeof code === 'string' && PG_STATUS_MAP[code]) {
      const mapped = PG_STATUS_MAP[code];
      this.logger.warn(`Database error ${code} mapped to HTTP ${mapped.status}`);
      response.status(mapped.status).json({ statusCode: mapped.status, message: mapped.message });
      return;
    }

    this.logger.error(
      'Unhandled exception',
      exception instanceof Error ? exception.stack : String(exception)
    );
    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      message: 'Internal server error'
    });
  }
}

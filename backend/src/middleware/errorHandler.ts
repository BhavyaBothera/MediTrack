import { Request, Response, NextFunction } from 'express';
import { redactLogData } from '../utils/validation';

export function errorHandler(
  err: any,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const isDev = process.env.NODE_ENV === 'development';
  const rawStatus = Number(err?.status || err?.statusCode || 500);
  const statusCode = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;

  // Handle Multer upload errors cleanly with 400/413 instead of 500
  if (err?.code === 'LIMIT_FILE_SIZE') {
    res.status(413).json({
      success: false,
      error: 'Uploaded file exceeds the 10 MB size limit.',
    });
    return;
  }

  console.error('[Error Handler]', redactLogData({
    statusCode,
    message: err?.message,
    path: req.path,
    method: req.method,
    ...(isDev && { stack: err?.stack }),
  }));

  res.status(statusCode).json({
    success: false,
    error: statusCode >= 500 && !isDev ? 'Internal Server Error' : err?.message || 'Internal Server Error',
    ...(isDev && statusCode >= 500 && { stack: err?.stack }),
  });
}


import multer from 'multer';
import { config } from '../config/index.js';

/**
 * Multipart parser for attachments. Files are buffered in memory (bounded by the limits
 * below), validated by content, then written to private storage by the service.
 */
export const uploadAttachments = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.storage.maxFileBytes,
    files: config.storage.maxFiles,
    fields: 5,
    fieldSize: 1024,
    parts: config.storage.maxFiles + 5,
  },
}).array('files', config.storage.maxFiles);

/** Single knowledge-base source document (PDF / text / markdown), bounded by KB_MAX_FILE_BYTES. */
export const uploadKbDocument = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.kb.maxFileBytes, files: 1, fields: 10, fieldSize: 1024, parts: 12 },
}).single('file');

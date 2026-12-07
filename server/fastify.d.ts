import type { Database } from './db.js';
import type { LocalStorage } from './storage.js';
import type { UploadCapacity } from './upload-capacity.js';
import type {} from '@fastify/multipart';
import type {} from './marketplace-calendar-clock.js';

declare module 'fastify' {
  interface FastifyInstance {
    db: Database;
    storage: LocalStorage;
    uploads: UploadCapacity;
  }
}

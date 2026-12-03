import { Inject, Injectable } from '@nestjs/common';
import { Collection } from 'mongodb';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AppError, BadRequest, MONGO, MongoService, NotFound, randomToken } from '../../../libs/common/src';

export const MEDIA_ID = /^med_[A-Za-z0-9_-]{20,40}$/;
const MAX_BYTES = 8 * 1024 * 1024;
const RATIOS: [string, number][] = [['9:16', 9 / 16], ['4:5', 4 / 5], ['1:1', 1], ['16:9', 16 / 9], ['1.91:1', 1.91]];

interface MediaDoc { _id: string; workspaceId: string; name: string; mime: 'image/jpeg' | 'image/png'; sizeBytes: number; width: number; height: number; createdBy: string; createdAt: Date }

/** Reads width and height from the file header. Returns null when the bytes are not a valid JPEG or PNG. */
export function imageInfo(b: Buffer): { mime: 'image/jpeg' | 'image/png'; width: number; height: number } | null {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) {
    return { mime: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1];
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
      const len = b.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { mime: 'image/jpeg', height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  return null;
}

export function nearestRatio(width: number, height: number): string {
  const r = width / height;
  return RATIOS.reduce((best, c) => (Math.abs(Math.log(r / c[1])) < Math.abs(Math.log(r / best[1])) ? c : best))[0];
}

/**
 * Stores uploaded images on disk (swap for S3 or Azure Blob in production; the interface stays the same) and serves them from an
 * unguessable public URL, because networks such as Instagram download the image themselves.
 */
@Injectable()
export class MediaService {
  private col: Collection<MediaDoc>;
  private dir = process.env.MEDIA_DIR || join(process.cwd(), '.data', 'media');

  constructor(@Inject(MONGO) mongo: MongoService) { this.col = mongo.collection('media'); }

  async upload(wsId: string, userId: string, body: unknown, rawName: string | undefined) {
    if (!Buffer.isBuffer(body) || !body.length) throw BadRequest('invalid_media', 'Send the image file as the request body (image/jpeg or image/png).');
    if (body.length > MAX_BYTES) throw new AppError(413, 'media_too_large', 'Images can be at most 8 MB.');
    const info = imageInfo(body);
    if (!info || !info.width || !info.height) throw BadRequest('invalid_media', 'This file is not a valid JPEG or PNG image.');
    if (info.width < 320) throw BadRequest('image_too_small', 'The image is too small. Use at least 320 pixels wide.');
    const id = `med_${randomToken(18)}`;
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, id), body, { flag: 'wx' });
    const name = (rawName || 'image').replace(/[^\w .()-]/g, '_').slice(0, 120);
    await this.col.insertOne({ _id: id, workspaceId: wsId, name, mime: info.mime, sizeBytes: body.length, width: info.width, height: info.height, createdBy: userId, createdAt: new Date() });
    return {
      mediaId: id, type: 'image' as const, name, ratio: nearestRatio(info.width, info.height), sizeMB: Math.round((body.length / 1048576) * 100) / 100,
      width: info.width, height: info.height, mime: info.mime, url: `/api/media/files/${id}`
    };
  }

  /** Public read by unguessable id (needed by Instagram). Only ever returns image bytes with a fixed content type. */
  async file(id: string) {
    if (!MEDIA_ID.test(id)) throw NotFound('Image');
    const doc = await this.col.findOne({ _id: id });
    const path = join(this.dir, id);
    if (!doc || !existsSync(path)) throw NotFound('Image');
    return { mime: doc.mime, stream: createReadStream(path), size: doc.sizeBytes };
  }
}

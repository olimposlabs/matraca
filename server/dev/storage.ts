import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectVersionsCommand, ListObjectsV2Command, ListPartsCommand, PutObjectCommand,
  S3Client, UploadPartCommand, type CompletedPart,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { recordingUploadLimits } from '../recording-uploads.js';
import { RecordingError } from '../recordings.js';
import { MarketplaceMaterialError } from '../marketplace-material-contract.js';
import type { OpenMaterialSource } from '../marketplace-material-leases.js';

export type DevCommand = { kind: 'recording' | 'evaluation' | 'mock-evaluation'; id: string };
export interface VersionedRecording {
  key: string;
  version: string;
  bytes: number;
  checksum: string;
}
type Manifest = { key: string; bytes: number; hashes: string[] };
const { maximumBytes, partBytes } = recordingUploadLimits;
const idPattern = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const keyPattern = new RegExp(`^recordings/${idPattern}/${idPattern}/${idPattern}$`, 'u');
const commandPattern = new RegExp(`^queue/(recording|evaluation|mock-evaluation)/(${idPattern})\\.json$`, 'u');
const bucketPattern = /^matraca-dev-[a-z0-9-]{3,47}$/u;
const isPrecondition = (error: unknown) => (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 412;
const isMissing = (error: unknown) => (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 404;
const checksum = (hex: string) => Buffer.from(hex, 'hex').toString('base64');

export function compositeChecksum(hashes: string[]) {
  return `${createHash('sha256').update(Buffer.concat(hashes.map(value => Buffer.from(value, 'hex')))).digest('base64')}-${hashes.length}`;
}

export function parseDevCommand(key: string): DevCommand | null {
  const match = commandPattern.exec(key);
  return match ? { kind: match[1] as DevCommand['kind'], id: match[2] } : null;
}

export class DevStorage {
  constructor(
    private readonly s3: S3Client,
    readonly mediaBucket: string,
    readonly workBucket: string,
  ) {
    if (!bucketPattern.test(mediaBucket) || !bucketPattern.test(workBucket) || mediaBucket === workBucket) {
      throw new Error('Buckets privados DEV inválidos.');
    }
  }

  async begin(key: string) {
    const result = await this.s3.send(new CreateMultipartUploadCommand({
      ...this.location(key), ContentType: 'application/octet-stream', ChecksumAlgorithm: 'SHA256',
      ChecksumType: 'COMPOSITE', ServerSideEncryption: 'AES256',
    }));
    if (!result.UploadId) throw new Error('Não foi possível iniciar o envio privado.');
    return result.UploadId;
  }

  async signPart(manifest: Manifest, uploadId: string, part: number) {
    const length = Math.min(partBytes, manifest.bytes - (part - 1) * partBytes);
    const hex = manifest.hashes[part - 1];
    if (length <= 0 || !hex || !/^[a-f0-9]{64}$/u.test(hex)) throw new RecordingError(400, 'Parte inválida.');
    const sha256 = checksum(hex);
    const url = await getSignedUrl(this.s3, new UploadPartCommand({
      ...this.location(manifest.key), UploadId: uploadId, PartNumber: part,
      ContentLength: length, ChecksumSHA256: sha256,
    }), {
      expiresIn: 120, signableHeaders: new Set(['content-length']),
      unhoistableHeaders: new Set(['x-amz-checksum-sha256']),
    });
    return { url, checksumSha256: sha256 };
  }

  async parts(manifest: Manifest, uploadId: string): Promise<CompletedPart[]> {
    const result = await this.s3.send(new ListPartsCommand({ ...this.location(manifest.key), UploadId: uploadId, MaxParts: 100 }))
      .catch(async (error: unknown) => {
        if ((error as { name?: string })?.name === 'NoSuchUpload' && await this.verify(manifest)) return null;
        throw error;
      });
    if (!result) return manifest.hashes.map((hash, index) => ({ PartNumber: index + 1, ChecksumSHA256: checksum(hash) }));
    if (result.IsTruncated) throw new RecordingError(422, 'O envio contém partes fora do manifesto.');
    const accepted: CompletedPart[] = [];
    for (const part of result.Parts ?? []) {
      const number = part.PartNumber ?? 0;
      const hash = manifest.hashes[number - 1];
      const bytes = Math.min(partBytes, manifest.bytes - (number - 1) * partBytes);
      if (!hash || part.Size !== bytes || part.ChecksumSHA256 !== checksum(hash) || !part.ETag) {
        throw new RecordingError(422, 'O tamanho ou o checksum de uma parte mudou.');
      }
      accepted.push({ PartNumber: number, ETag: part.ETag, ChecksumSHA256: part.ChecksumSHA256 });
    }
    return accepted.sort((a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0));
  }

  private async verify(manifest: Manifest, version?: string): Promise<VersionedRecording | null> {
    const metadata = await this.s3.send(new HeadObjectCommand({
      ...this.location(manifest.key), VersionId: version, ChecksumMode: 'ENABLED',
    })).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (!metadata) return null;
    const expected = compositeChecksum(manifest.hashes);
    if (!metadata.VersionId || metadata.VersionId === 'null' || metadata.ContentLength !== manifest.bytes
      || metadata.ChecksumSHA256 !== expected || (version && metadata.VersionId !== version)) {
      throw new RecordingError(422, 'O objeto privado não confere com o manifesto.');
    }
    return { key: manifest.key, version: metadata.VersionId, bytes: manifest.bytes, checksum: expected };
  }

  async finish(manifest: Manifest, uploadId: string) {
    const parts = await this.parts(manifest, uploadId);
    if (parts.length !== manifest.hashes.length || parts.some((part, index) => part.PartNumber !== index + 1)) {
      throw new RecordingError(409, 'Ainda há partes pendentes neste envio.');
    }
    if (parts.every(part => !part.ETag)) {
      const assembled = await this.verify(manifest);
      if (assembled) return assembled;
      throw new Error('O objeto privado ficou indisponível.');
    }
    const completed = await this.s3.send(new CompleteMultipartUploadCommand({
      ...this.location(manifest.key), UploadId: uploadId, IfNoneMatch: '*',
      ChecksumType: 'COMPOSITE', MultipartUpload: { Parts: parts },
    }));
    if (!completed.VersionId) throw new Error('A versão do objeto DEV ficou indisponível.');
    const verified = await this.verify(manifest, completed.VersionId);
    if (!verified) throw new Error('O objeto DEV ainda está indisponível.');
    return verified;
  }

  async abort(key: string, uploadId: string) {
    await this.s3.send(new AbortMultipartUploadCommand({ ...this.location(key), UploadId: uploadId })).catch((error: unknown) => {
      if ((error as { name?: string })?.name !== 'NoSuchUpload') throw error;
    });
  }

  async remove(key: string, version: string) {
    await this.s3.send(new DeleteObjectCommand({ ...this.location(key), VersionId: version }));
  }

  signRead(key: string, version: string, mime: string, head = false) {
    const frozen = { ...this.location(key), VersionId: version };
    const command = head ? new HeadObjectCommand(frozen) : new GetObjectCommand({
      ...frozen, ResponseContentType: mime, ResponseCacheControl: 'private, no-store',
    });
    return getSignedUrl(this.s3, command, { expiresIn: 60 });
  }

  async dispatch(command: DevCommand) {
    const key = `queue/${command.kind}/${command.id}.json`;
    if (!parseDevCommand(key)) throw new Error('Identificador de processamento inválido.');
    try {
      await this.s3.send(new PutObjectCommand({
        Bucket: this.workBucket, Key: key, Body: '{}', ContentType: 'application/json',
        ServerSideEncryption: 'AES256', IfNoneMatch: '*',
      }), { abortSignal: AbortSignal.timeout(4000) });
    } catch (error) {
      if (!isPrecondition(error)) throw error;
    }
  }

  artifactKey(id: string, attempt: number, suffix: string) {
    const key = `derived/${id}/${attempt}/${suffix}`;
    this.artifact(key);
    return key;
  }

  private artifact(key: string) {
    if (!new RegExp(`^derived/${idPattern}/[1-3]/${idPattern}$`, 'u').test(key)) throw new Error('Chave de derivado inválida.');
    return { Bucket: this.workBucket, Key: key };
  }

  signArtifactWrite(key: string) {
    return getSignedUrl(this.s3, new PutObjectCommand(this.artifact(key)), { expiresIn: 160 });
  }

  async readArtifact(key: string, signal: AbortSignal) {
    const result = await this.s3.send(new GetObjectCommand(this.artifact(key)), { abortSignal: signal });
    if (!result.Body || !result.ContentLength || result.ContentLength > 17 * 1024 ** 2) throw new Error('Derivado indisponível.');
    const data = Buffer.from(await result.Body.transformToByteArray());
    if (data.byteLength !== result.ContentLength) throw new Error('Derivado incompleto.');
    return data;
  }

  async removeArtifact(key: string) {
    await this.s3.send(new DeleteObjectCommand(this.artifact(key)));
  }

  /** Used by the temporary operator function on an explicitly selected fixture. */
  async purgeRecording(key: string) {
    const location = this.location(key);
    for (;;) {
      const entries = await this.s3.send(new ListObjectVersionsCommand({ Bucket: location.Bucket, Prefix: location.Key, MaxKeys: 100 }));
      const versions = [...entries.Versions ?? [], ...entries.DeleteMarkers ?? []].filter(item => item.Key === key);
      if (!versions.length) return;
      for (const item of versions) {
        if (!item.VersionId) throw new Error('Versão da fixture DEV indisponível.');
        await this.remove(key, item.VersionId);
      }
    }
  }

  async purgeCommand(command: DevCommand) {
    const Key = `queue/${command.kind}/${command.id}.json`;
    if (!parseDevCommand(Key)) throw new Error('Comando inválido.');
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.workBucket, Key }));
  }

  async purgeArtifacts(id: string) {
    if (!new RegExp(`^${idPattern}$`, 'u').test(id)) throw new Error('Avaliação inválida.');
    const group = `derived/${id}/`;
    for (;;) {
      const items = await this.s3.send(new ListObjectsV2Command({ Bucket: this.workBucket, Prefix: group, MaxKeys: 100 }));
      if (!items.Contents?.length) return;
      for (const item of items.Contents) {
        if (!item.Key?.startsWith(group)) throw new Error('Derivado fora da fixture.');
        await this.removeArtifact(item.Key);
      }
    }
  }

  async readRecording(object: VersionedRecording, signal: AbortSignal) {
    if (object.bytes < 1 || object.bytes > maximumBytes || !object.version) throw new Error('Referência de mídia inválida.');
    const stored = await this.s3.send(new GetObjectCommand({
      ...this.location(object.key), VersionId: object.version, ChecksumMode: 'ENABLED',
    }), { abortSignal: signal });
    if (!stored.Body || stored.ContentLength !== object.bytes || stored.VersionId !== object.version
      || stored.ChecksumSHA256 !== object.checksum) throw new Error('Mídia privada indisponível.');
    return stored.Body.transformToWebStream();
  }

  openSharedRecording: OpenMaterialSource = async recording => {
    const version = recording.object_version_id;
    if (!version) throw new MarketplaceMaterialError(404, 'A mídia não está disponível.');
    const frozen = { ...this.location(recording.object_key), VersionId: version };
    const info = await this.s3.send(new HeadObjectCommand(frozen), { abortSignal: AbortSignal.timeout(3500) });
    const size = info.ContentLength ?? 0;
    if (size !== Number(recording.byte_length) || info.VersionId !== version || size < 1 || size > maximumBytes) {
      throw new MarketplaceMaterialError(404, 'A mídia não está disponível.');
    }
    const controller = new AbortController();
    const s3 = this.s3;
    return {
      size,
      stream({ start, end }) {
        return Readable.from((async function* () {
          const response = await s3.send(new GetObjectCommand({ ...frozen, Range: `bytes=${start}-${end}` }), { abortSignal: controller.signal });
          if (!response.Body || response.ContentLength !== end - start + 1 || response.VersionId !== version) {
            throw new MarketplaceMaterialError(404, 'A mídia não está disponível.');
          }
          yield* Readable.from(response.Body.transformToWebStream());
        })());
      },
      async close() { controller.abort(); },
    };
  };

  private location(key: string) {
    if (!keyPattern.test(key)) throw new Error('Chave de mídia DEV inválida.');
    return { Bucket: this.mediaBucket, Key: key };
  }
}

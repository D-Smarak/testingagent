import type pg from 'pg';
import type {S3Client} from '@aws-sdk/client-s3';

export type Deps = {db: pg.Pool; s3: S3Client; bucket: string; artifactMaxBytes: number; allowedOrigins: string[]};

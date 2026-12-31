import type pg from 'pg';
import type {S3Client} from '@aws-sdk/client-s3';
import type {EventBus} from '../services/event-bus.ts';

export type Deps = {db: pg.Pool; s3: S3Client; bucket: string; artifactMaxBytes: number; allowedOrigins: string[]; events?: EventBus; /** How long a chat message waits for the model; tests make it short. */ chatTimeoutMs?: number};

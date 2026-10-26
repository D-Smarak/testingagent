import {S3Client,CreateBucketCommand,HeadBucketCommand,PutObjectCommand,GetObjectCommand} from '@aws-sdk/client-s3';
import {config,runtime,digest} from './config.ts';
export const s3=new S3Client({endpoint:config.s3Endpoint,region:'us-east-1',forcePathStyle:true,credentials:{accessKeyId:runtime.s3AccessKey,secretAccessKey:runtime.s3SecretKey}});
export async function ensureBucket(){try{await s3.send(new HeadBucketCommand({Bucket:config.bucket}));}catch{await s3.send(new CreateBucketCommand({Bucket:config.bucket}));}}
export async function putEvidence(key:string,data:Buffer,mime:string,sha256:string){if(digest(data)!==sha256)throw Error('Artifact checksum mismatch');await s3.send(new PutObjectCommand({Bucket:config.bucket,Key:key,Body:data,ContentType:mime,Metadata:{sha256}}));}
export async function getEvidence(key:string){return s3.send(new GetObjectCommand({Bucket:config.bucket,Key:key}));}

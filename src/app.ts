#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib/core';
import { FlowA } from './stacks/flow-a';
import { FlowB } from './stacks/flow-b';
import { PeeringRoutes } from './stacks/peering-routes';

/* 
 * CDK app for deploying two MediaConnect flows in different regions,
 * where Flow-A uses a file source and Flow-B uses a VPC source.
 * The flows are connected through VPC peering and cross-region references.
 * This demonstrates international transmission of live video using AWS MediaConnect.
 */

const FLOW_A_REGION = 'eu-central-1';
const FLOW_B_REGION = 'ap-northeast-1';
const FLOW_A_VPC_CIDR = '192.168.0.0/24';
const FLOW_B_VPC_CIDR = '192.168.1.0/24';
const SRT_INGEST_PORT = 5000;
const SRT_MIN_LATENCY_MS = 1000;
const SRT_SECRET_NAME = 'cross-region-srt-secret';
const SOURCE_TYPE = 'MP4_FILE'; // 'MP4_FILE' | 'TS_FILE'
const SOURCE_URL = 's3://example/1080i@59.mp4';
const ALARM_EMAIL = 'user@example.com';

const app = new cdk.App();

// 1. Create Flow-B (Tokyo) — we need its VPC ID and flow ingest IP
const flowBStack = new FlowB(app, 'Flow-B', {
  crossRegionReferences: true,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: FLOW_B_REGION,
  },
  vpcCIDR: FLOW_B_VPC_CIDR,
  peerRegion: FLOW_A_REGION,
  srtSecretName: SRT_SECRET_NAME,
  alarmEmail: ALARM_EMAIL,
  sourceIngestPort: SRT_INGEST_PORT,
  sourceMinLatencyMs: SRT_MIN_LATENCY_MS,
});

// 2. Create Flow-A (Frankfurt) with VPC peering to Flow-B
const flowAStack = new FlowA(app, 'Flow-A', {
  crossRegionReferences: true,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: FLOW_A_REGION,
  },
  sourceSettings: {
    fileType: SOURCE_TYPE,
    fileUrl: SOURCE_URL,
  },
  vpcSettings: {
    cidr: FLOW_A_VPC_CIDR,
    peerCidr: FLOW_B_VPC_CIDR,
    peerId: flowBStack.feed.vpc!.vpcId,
    peerRegion: FLOW_B_REGION,
  },
  crossRegionSecretName: SRT_SECRET_NAME,
  destinations: [
    {
      ip: flowBStack.feed.flow.attrSourceIngestIp,
      port: SRT_INGEST_PORT,
      minLatencyMs: SRT_MIN_LATENCY_MS,
    },
  ],
});

// 3. Add peering routes to Flow-B's VPC (separate stack to avoid circular dependency)
new PeeringRoutes(app, 'Flow-B-PeeringRoutes', {
  crossRegionReferences: true,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: FLOW_B_REGION,
  },
  vpc: flowBStack.vpc,
  peerVpcCIDR: FLOW_A_VPC_CIDR,
  peeringConnectionId: flowAStack.peeringConnectionId,
});

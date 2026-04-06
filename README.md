# AWS CDK app for cross-region SRT feed demo

## Summary

This demo shows an encrypted cross-region SRT feed from AWS Frankfurt (eu-central-1) to Tokyo (ap-northeast-1) using AWS Elemental MediaConnect.

![Architecture Diagram](./Cross-region-SRT-feed.drawio.svg)

- An S3 file is used as the source; MediaLive converts it into an SRT stream
- Two VPCs in different regions are connected via VPC peering
- Each VPC has a MediaConnect VPC interface for private connectivity
- The SRT feed is encrypted using `srt-password` with a shared secret replicated across regions via AWS Secrets Manager
- An EC2 instance (Windows Server with OBS Studio) is deployed in Tokyo for previewing the SRT output via RDP
- CloudWatch alarm monitors `SourceNotRecoveredPackets` on Flow-B and sends notifications via SNS

### Workflow

```
S3 bucket ──(file)──▶ MediaLive Channel in FRA
  ──(SRT, encrypted)──▶ MediaConnect Flow-A in FRA
  ──(SRT, encrypted, cross-region via VPC peering)──▶ MediaConnect Flow-B in NRT
  ──(SRT, unencrypted)──▶ OBS Studio on EC2 in NRT
```

## Install

1. Setup CDK environment (including Node.js)

2. Install this CDK app

```bash
git clone https://github.com/kuu/awscdk-app-mediaconnect-cross-region-srt-feed.git
cd awscdk-app-mediaconnect-cross-region-srt-feed
npm install
```

3. Modify `src/app.ts` if necessary, e.g. for changing the source file, regions, CIDR blocks, alarm email, etc.

## Deploy

```bash
npm run deploy
```

- It will take 10 ~ 20 minutes to deploy all the resources
- Even after the deployment finishes, you may not be able to login to the Windows instance until the NVIDIA driver is installed and the system reboots (another 5 ~ 10 minutes)
- Once you can login the Windows instance via RDP, open OBS Studio and configure the SRT source using the `Flow-B-SrtListenerUrl` output
- You will receive SNS subscription confirmation emails in each region — make sure to confirm them

## Resources

The following resources will be deployed:

### Flow-A stack (eu-central-1)
- AWS::EC2::VPC x 1
- AWS::EC2::VPCPeeringConnection x 1
- AWS::MediaLive::Input x 1
- AWS::MediaLive::Channel x 1
- AWS::MediaConnect::Flow x 1
- AWS::MediaConnect::FlowOutput x 1
- AWS::SecretsManager::Secret x 1 (for intra-region SRT)

### Flow-B stack (ap-northeast-1)
- AWS::EC2::VPC x 1
- AWS::MediaConnect::Flow x 1
- AWS::MediaConnect::FlowOutput x 1
- AWS::EC2::Instance x 1 (Windows Server with OBS Studio)
- AWS::EC2::VPCEndpoint x 3 (for Systems Manager access in private subnet)
- AWS::SecretsManager::Secret x 1 (for cross-region SRT, replicated to eu-central-1)
- AWS::SNS::Topic x 1
- AWS::CloudWatch::Alarm x 1

### Flow-B-PeeringRoutes stack (ap-northeast-1)
- AWS::EC2::Route x 2 (peering routes in Flow-B's VPC)

## Outputs

After the deployment, the following information will be printed:

- MediaConnect flow ARNs (Flow-A and Flow-B)
- SRT listener URL for OBS configuration
- SRT listener output ARN
- Command to start port forwarding for RDP connection
- Instruction on how to connect via RDP client

## Cleanup

```bash
npm run destroy ; npm run destroy
```

Note: You may need to run `npm run destroy` twice due to a race condition where the MediaConnect flow deletion is attempted before the flow reaches STANDBY state.

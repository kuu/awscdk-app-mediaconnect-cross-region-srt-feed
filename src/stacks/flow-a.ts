import * as cdk from 'aws-cdk-lib/core';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as asm from 'aws-cdk-lib/aws-secretsmanager';
import * as cr from 'aws-cdk-lib/custom-resources';
import { CfnFlow, CfnFlowOutput } from 'aws-cdk-lib/aws-mediaconnect';
import { LiveFeedFromFile } from 'awscdk-construct-mediaconnect-flow';

interface SourceInfo {
  readonly fileType: 'MP4_FILE' | 'TS_FILE';
  readonly fileUrl: string;
}

interface VpcInfo {
  readonly cidr: string;
  readonly peerCidr: string;
  readonly peerId: string;
  readonly peerRegion: string;
}

interface Destination {
  readonly ip: string;
  readonly port: number;
  readonly minLatencyMs?: number;
}

interface FlowAProps extends cdk.StackProps {
  readonly sourceSettings: SourceInfo;
  readonly vpcSettings: VpcInfo;
  readonly crossRegionSecretName: string;
  readonly destinations: Destination[];
}

export class FlowA extends cdk.Stack {
  public readonly feed: LiveFeedFromFile;
  public readonly peeringConnectionId: string;
  constructor(scope: Construct, id: string, props: FlowAProps) {
    super(scope, id, props);

    const {
      sourceSettings: {
        fileType: sourceFileType,
        fileUrl: sourceFileUrl
      },
      vpcSettings: {
        cidr: vpcCIDR,
        peerCidr: peerVpcCIDR,
        peerId: peerVpcId,
        peerRegion,
      },
      crossRegionSecretName,
      destinations
    } = props;


    // Create a VPC
    const vpc = new ec2.Vpc(this, `${id}-VPC`, {
      maxAzs: 2,
      ipAddresses: ec2.IpAddresses.cidr(vpcCIDR),
      flowLogs: {
        'video-flow-logs': {
          destination: ec2.FlowLogDestination.toCloudWatchLogs(),
        },
      },
    });
    vpc.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Create a VPC peering connection
    const vpcPeering = new ec2.CfnVPCPeeringConnection(this, `${id}-CfnVPCPeeringConnection`, {
      peerVpcId,
      peerRegion,
      vpcId: vpc.vpcId,
    });
    vpcPeering.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Export the peering connection ID for the peer stack to add routes
    this.peeringConnectionId = vpcPeering.attrId;

    // Add routes to private subnets to reach the peer VPC via the peering connection
    vpc.privateSubnets.forEach((subnet, i) => {
      new ec2.CfnRoute(this, `${id}-PeerRoute-Private-${i}`, {
        routeTableId: subnet.routeTable.routeTableId,
        destinationCidrBlock: peerVpcCIDR,
        vpcPeeringConnectionId: vpcPeering.attrId,
      });
    });

    // Create a security group for SRT listener ports
    const description = 'For SRT listener ports';
    const sg = new ec2.SecurityGroup(this, `${id}-SecurityGroup`, {
      vpc,
      description,
      allowAllOutbound: true,
    });
    sg.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    sg.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.udp(5000),
      description,
    );

    // Create an ASM secret for the intra-region SRT (MediaLive → Flow-A, srt-password)
    const secret = new asm.Secret(this, `${id}-SRT-Secret`, {
      secretName: `${id}-mediaconnect-demo-secret`,
      generateSecretString: {
        excludePunctuation: true,
        passwordLength: 16,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Look up the replica of the cross-region SRT secret (primary is in Flow-B's region)
    // Use a custom resource to get the full ARN (with random suffix) at deploy time
    const secretLookup = new cr.AwsCustomResource(this, `${id}-SecretLookup`, {
      onCreate: {
        service: 'SecretsManager',
        action: 'DescribeSecret',
        parameters: { SecretId: crossRegionSecretName },
        physicalResourceId: cr.PhysicalResourceId.of(`${id}-SecretLookup`),
        outputPaths: ['ARN'],
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({
        resources: cr.AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
    });
    const crossRegionSecretArn = secretLookup.getResponseField('ARN');
    const crossRegionSecret = asm.Secret.fromSecretCompleteArn(this, `${id}-CrossRegion-SRT-Secret`, crossRegionSecretArn);

    // Create an IAM role for MediaConnect to access ASM and VPC
    const role = new iam.Role(this, `${id}-MediaConnectRole`, {
      assumedBy: new iam.ServicePrincipal('mediaconnect.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonVPCFullAccess'),
      ],
    });
    secret.grantRead(role);
    crossRegionSecret.grantRead(role);

    // Create MediaConnect Flow
    this.feed = new LiveFeedFromFile(this, `${id}-LiveFeedFromFile`, {
      name: id,
      file: {
        type: sourceFileType,
        url: sourceFileUrl,
      },
      source: {
        protocol: 'SRT',
        type: 'VPC-SOURCE',
      },
      sourceIngestPort: 5000,
      encoderSpec: {
          framerateNumerator: 30000,
          framerateDenominator: 1001,
          scanType: 'INTERLACED',
          width: 1920,
          height: 1080,
          // profile: 'HIGH_10BIT',
          timecodeBurninPrefix: 'WF',
      },
      vpc,
      vpcConfig: {
          subnetId: vpc.privateSubnets[0].subnetId,
          availabilityZone: vpc.availabilityZones[0],
          enableNDI: false,
      },
      sg,
      secretParams: {
        secret,
        role,
        keyType: 'srt-password',
      },
    });

    const { flow } = this.feed;

    // Output the Flow ARN
    new cdk.CfnOutput(this, `${id}-FlowArn`, {
      value: flow.attrFlowArn,
      description: 'ARN of the MediaConnect Flow',
    });

    // Get the VPC interface name
    const vpcInterface = Array.isArray(flow.vpcInterfaces) ? flow.vpcInterfaces[0] : undefined;
    const vpcInterfaceName = vpcInterface ? (vpcInterface as CfnFlow.VpcInterfaceProperty).name : undefined;

    // Create SRT caller outputs
    destinations.forEach(({ ip, port, minLatencyMs }, i) => {
      new CfnFlowOutput(this, `${id}-SrtCallerOutput-${i + 1}`, {
        flowArn: flow.attrFlowArn,
        description: `SRT caller output ${i + 1}`,
        protocol: 'srt-caller',
        destination: ip,
        port: port,
        minLatency: minLatencyMs,
        encryption: {
          keyType: 'srt-password',
          roleArn: role.roleArn,
          secretArn: crossRegionSecret.secretArn,
        },
        vpcInterfaceAttachment: {
          vpcInterfaceName,
        },
      });
    });
  }
}

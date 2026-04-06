import * as cdk from 'aws-cdk-lib/core';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

interface PeeringRoutesProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  readonly peerVpcCIDR: string;
  readonly peeringConnectionId: string;
}

/**
 * A separate stack to add VPC peering routes.
 * This breaks the circular dependency between Flow-A and Flow-B:
 *   Flow-B creates VPC → Flow-A uses VPC ID for peering → this stack adds routes to Flow-B's VPC.
 */
export class PeeringRoutes extends cdk.Stack {
  constructor(scope: Construct, id: string, props: PeeringRoutesProps) {
    super(scope, id, props);

    const { vpc, peerVpcCIDR, peeringConnectionId } = props;

    vpc.privateSubnets.forEach((subnet, i) => {
      new ec2.CfnRoute(this, `PeerRoute-Private-${i}`, {
        routeTableId: subnet.routeTable.routeTableId,
        destinationCidrBlock: peerVpcCIDR,
        vpcPeeringConnectionId: peeringConnectionId,
      });
    });
  }
}

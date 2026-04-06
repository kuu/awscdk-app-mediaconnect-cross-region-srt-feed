import * as cdk from 'aws-cdk-lib/core';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as asm from 'aws-cdk-lib/aws-secretsmanager';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as cw from 'aws-cdk-lib/aws-cloudwatch';
import * as cw_actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sns_subs from 'aws-cdk-lib/aws-sns-subscriptions';
import { CfnFlow, CfnFlowOutput } from 'aws-cdk-lib/aws-mediaconnect';
import { LiveFeed } from 'awscdk-construct-mediaconnect-flow';

interface FlowBProps extends cdk.StackProps {
  readonly vpcCIDR: string,
  readonly peerRegion: string;
  readonly srtSecretName: string;
  readonly alarmEmail: string;
  readonly sourceIngestPort?: number;
  readonly sourceMinLatencyMs?: number;
  readonly outputListenerPort?: number;
  readonly outputListenerMinLatencyMs?: number;
}

export class FlowB extends cdk.Stack {
  public readonly feed: LiveFeed;
  public readonly vpc: ec2.Vpc;
  public readonly crossRegionSecret: asm.Secret;
  constructor(scope: Construct, id: string, props: FlowBProps) {
    super(scope, id, props);

    const {
      vpcCIDR,
      peerRegion,
      srtSecretName,
      alarmEmail,
      sourceIngestPort = 5000,
      sourceMinLatencyMs = 1000,
      outputListenerPort = 5001,
      outputListenerMinLatencyMs = 1000,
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
    this.vpc = vpc;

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
      ec2.Port.udpRange(sourceIngestPort, outputListenerPort),
      description,
    );

    // Create the cross-region SRT secret HERE (primary in Tokyo, replicated to Frankfurt)
    // This ensures Flow-B has the full secret ARN natively — no partial ARN issues.
    const secret = new asm.Secret(this, `${id}-CrossRegion-SRT-Secret`, {
      secretName: srtSecretName,
      generateSecretString: {
        excludePunctuation: true,
        passwordLength: 16,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      replicaRegions: [{ region: peerRegion }],
    });
    this.crossRegionSecret = secret;

    // Create an IAM role for MediaConnect to access ASM and VPC
    const role = new iam.Role(this, `${id}-MediaConnectRole`, {
      assumedBy: new iam.ServicePrincipal('mediaconnect.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonVPCFullAccess'),
      ],
    });
    secret.grantRead(role);

    this.feed = new LiveFeed(this, `${id}-LiveFeed`, {
      name: id,
      source: {
        protocol: 'SRT',
        type: 'VPC-SOURCE',
        minLatency: sourceMinLatencyMs,
      },
      sourceIngestPort,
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

    // Create an SRT listener output
    const srtListenerOutput = new CfnFlowOutput(this, `${id}-SrtListenerOutput`, {
      flowArn: flow.attrFlowArn,
      description: `SRT listener output`,
      protocol: 'srt-listener',
      port: outputListenerPort,
      minLatency: outputListenerMinLatencyMs,
      vpcInterfaceAttachment: {
        vpcInterfaceName,
      },
    });

    // Look up the SRT listener output's ListenerAddress via DescribeFlow
    // (not available as a CloudFormation attribute)
    const outputLookup = new cr.AwsCustomResource(this, `${id}-OutputListenerLookup`, {
      onCreate: {
        service: 'MediaConnect',
        action: 'DescribeFlow',
        parameters: { FlowArn: flow.attrFlowArn },
        physicalResourceId: cr.PhysicalResourceId.of(`${id}-OutputListenerLookup`),
        outputPaths: ['Flow.Outputs.0.ListenerAddress'],
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({
        resources: cr.AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
    });
    outputLookup.node.addDependency(srtListenerOutput);

    const listenerAddress = outputLookup.getResponseField('Flow.Outputs.0.ListenerAddress');

    // Output the SRT listener URL for OBS configuration
    new cdk.CfnOutput(this, `${id}-SrtListenerUrl`, {
      value: `srt://${listenerAddress}:${outputListenerPort}`,
      description: 'SRT listener URL for OBS',
    });

    // CloudWatch alarm for source not-recovered packets
    const alarmTopic = new sns.Topic(this, `${id}-AlarmTopic`);
    alarmTopic.addSubscription(new sns_subs.EmailSubscription(alarmEmail));

    const alarm = new cw.Alarm(this, `${id}-SourceNotRecoveredPackets`, {
      metric: new cw.Metric({
        namespace: 'AWS/MediaConnect',
        metricName: 'SourceNotRecoveredPackets',
        dimensionsMap: { FlowARN: flow.attrFlowArn },
        statistic: 'Sum',
        period: cdk.Duration.seconds(60),
      }),
      threshold: 0,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 5,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
      alarmDescription: `${id}: Source not-recovered packets > 0`,
    });
    alarm.addAlarmAction(new cw_actions.SnsAction(alarmTopic));

    //Create EC2 instance for monitoring the SRT feed
    const instance = createDestination(this, id, vpc);
  }
}

export function createDestination(scope: Construct, id: string, vpc: ec2.IVpc, localRdpPort = 13389): ec2.Instance {
  // Create VPC endpoints for SSM connectivity from private subnet
  new ec2.InterfaceVpcEndpoint(scope, `SSMEndpoint-${id}`, {
    vpc,
    service: ec2.InterfaceVpcEndpointAwsService.SSM,
    privateDnsEnabled: false,
    subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
  });
  new ec2.InterfaceVpcEndpoint(scope, `SSMMessagesEndpoint-${id}`, {
    vpc,
    service: ec2.InterfaceVpcEndpointAwsService.SSM_MESSAGES,
    privateDnsEnabled: false,
    subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
  });
  new ec2.InterfaceVpcEndpoint(scope, `EC2MessagesEndpoint-${id}`, {
    vpc,
    service: ec2.InterfaceVpcEndpointAwsService.EC2_MESSAGES,
    privateDnsEnabled: false,
    subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
  });
  
  // Create a security group
  const sg = new ec2.SecurityGroup(scope, `SecurityGroup-${id}`, {
    vpc,
    description: 'Allow RDP connections',
    allowAllOutbound: true,
  });
  sg.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(3389), 'Allow RDP connections');
  sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcpRange(5959, 65535), 'Allow NDI traffic');
  
  // Create IAM role for the instance
  const instanceRole = new iam.Role(scope, `G6eInstanceRole-${id}`, {
    assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
    managedPolicies: [
      iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      iam.ManagedPolicy.fromAwsManagedPolicyName('CloudWatchAgentServerPolicy'),
    ],
  });

  // Create user data with RDP password, OBS Studio, and NVIDIA driver installation
  const userData = ec2.UserData.forWindows();
  
  userData.addCommands('<powershell>',
    '# Set execution policy to allow script execution',
    'Set-ExecutionPolicy Unrestricted -Force',
    
    '# Create log directory for troubleshooting',
    'New-Item -Path "C:\\SetupLogs" -ItemType Directory -Force',
    'Start-Transcript -Path "C:\\SetupLogs\\userdata-execution.log" -Append',
    'Write-Output "Starting UserData script execution at $(Get-Date)"',
    
    '# Disable EC2Launch password generation',
    'try {',
    '    $EC2LaunchSettingsFile = "C:\\ProgramData\\Amazon\\EC2Launch\\settings\\LaunchConfig.json"',
    '    if (Test-Path $EC2LaunchSettingsFile) {',
    '        $EC2LaunchSettings = Get-Content $EC2LaunchSettingsFile | ConvertFrom-Json',
    '        $EC2LaunchSettings.adminPasswordType = "Specify"',
    '        $EC2LaunchSettings.adminPassword = "AdminPass123!"',
    '        $EC2LaunchSettings | ConvertTo-Json -Depth 5 | Set-Content $EC2LaunchSettingsFile',
    '        Write-Output "EC2Launch settings updated to use specified password"',
    '    } else {',
    '        Write-Output "EC2Launch settings file not found"',
    '    }',
    '} catch {',
    '    Write-Output "Error updating EC2Launch settings: $_"',
    '}',
    
    '# Set Administrator password',
    'try {',
    '    $AdminPassword = "AdminPass123!"',
    '    $SecurePassword = ConvertTo-SecureString $AdminPassword -AsPlainText -Force',
    '    Set-LocalUser -Name Administrator -Password $SecurePassword -PasswordNeverExpires $true',
    '    Write-Output "Administrator password set successfully"',
    '} catch {',
    '    Write-Output "Error setting Administrator password: $_"',
    '}',
    
    '# Enable RDP',
    'Set-ItemProperty -Path "HKLM:\\System\\CurrentControlSet\\Control\\Terminal Server" -Name "fDenyTSConnections" -Value 0',
    'Enable-NetFirewallRule -DisplayGroup "Remote Desktop"',
    'Add-LocalGroupMember -Group "Remote Desktop Users" -Member "Administrator" -ErrorAction SilentlyContinue',
    'Write-Output "RDP enabled"',
    
    '# Create installation directory',
    'New-Item -Path "C:\\Installs" -ItemType Directory -Force',
    
    '# Create a file with credentials info',
    'New-Item -Path "C:\\AdminInfo" -ItemType Directory -Force',
    'Set-Content -Path "C:\\AdminInfo\\admin-credentials.txt" -Value "Administrator password: AdminPass123!"',
    
    '# Enable TLS 1.2 for downloads',
    '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
    
    '# Install NVIDIA Driver',
    'try {',
    '    Write-Output "Installing NVIDIA Driver..."',
    '    Invoke-WebRequest -Uri "https://nvidia-gaming.s3.amazonaws.com/windows/552.13_Cloud_Gaming_win10_win11_server2022_dch_64bit_international.exe" -OutFile "C:\\Installs\\NVIDIA_DRIVER_INSTALLER.exe"',
    '    Start-Process -FilePath "C:\\Installs\\NVIDIA_DRIVER_INSTALLER.exe" -ArgumentList "/s" -Wait',
    '    Write-Output "NVIDIA Driver installed successfully"',
    '    ',
    '    # Enable GPU for RDP',
    '    New-Item -Path "HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services" -Force -ErrorAction SilentlyContinue | Out-Null',
    '    Set-ItemProperty -Path "HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services" -Name "bEnumerateHWBeforeSW" -Value 1 -Type DWord -Force',
    '    Set-ItemProperty -Path "HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services" -Name "AVC444ModePreferred" -Value 1 -Type DWord -Force',
    '    Set-ItemProperty -Path "HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services" -Name "AVCHardwareEncoding" -Value 1 -Type DWord -Force',
    '    Set-ItemProperty -Path "HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services" -Name "bEnableHwAcceleration" -Value 1 -Type DWord -Force',
    '    Write-Output "GPU acceleration for RDP enabled"',
    '} catch {',
    '    Write-Output "Error installing NVIDIA Driver: $_"',
    '}',
    
    '# Verify driver installation',
    'try {',
    '    $videoController = Get-WmiObject Win32_VideoController | Where-Object { $_.Name -like "*NVIDIA*" }',
    '    if ($videoController) {',
    '        Write-Output "NVIDIA driver installed successfully:"',
    '        Write-Output "Name: $($videoController.Name)"',
    '        Write-Output "Driver Version: $($videoController.DriverVersion)"',
    '        Write-Output "Video Mode: $($videoController.VideoModeDescription)"',
    '    } else {',
    '        Write-Output "NVIDIA driver not detected after installation."',
    '    }',
    '} catch {',
    '    Write-Output "Error checking driver status: $_"',
    '}',
    
    '# Install OBS Studio',
    'try {',
    '    Write-Output "Installing OBS Studio..."',
    '    Invoke-WebRequest -Uri https://cdn-fastly.obsproject.com/downloads/OBS-Studio-32.0.2-Windows-x64-Installer.exe -OutFile C:\\Installs\\OBS-Studio-Installer.exe',
    '    Start-Process -FilePath "C:\\Installs\\OBS-Studio-Installer.exe" -ArgumentList "/S" -Wait',
    '    Write-Output "OBS Studio installed successfully"',
    '} catch {',
    '    Write-Output "Error installing OBS Studio: $_"',
    '}',

    '# Create a password maintenance script to ensure password remains consistent',
    '$passwordScript = @"',
    'Start-Transcript -Path "C:\\SetupLogs\\password-maintenance.log" -Append',
    'Write-Output "Running password maintenance script at $(Get-Date)"',
    '',
    '# Reset Administrator password to ensure it remains consistent',
    '$Password = "AdminPass123!"',
    '$SecurePassword = ConvertTo-SecureString $Password -AsPlainText -Force',
    'Set-LocalUser -Name Administrator -Password $SecurePassword -PasswordNeverExpires $true',
    'Write-Output "Administrator password reset"',
    '',
    '# Ensure RDP is enabled',
    'Set-ItemProperty -Path "HKLM:\\System\\CurrentControlSet\\Control\\Terminal Server" -Name "fDenyTSConnections" -Value 0',
    'Enable-NetFirewallRule -DisplayGroup "Remote Desktop"',
    'Write-Output "RDP enabled"',
    '',
    'Write-Output "Password maintenance script completed at $(Get-Date)"',
    'Stop-Transcript',
    '"@',
    
    '# Save the password maintenance script',
    'Set-Content -Path "C:\\AdminInfo\\password-maintenance.ps1" -Value $passwordScript',
    
    '# Create a scheduled task for password maintenance',
    '$action = New-ScheduledTaskAction -Execute "PowerShell.exe" -Argument "-ExecutionPolicy Bypass -File C:\\AdminInfo\\password-maintenance.ps1"',
    '$trigger = New-ScheduledTaskTrigger -Daily -At "3:00 AM"',
    '$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest',
    'Register-ScheduledTask -TaskName "PasswordMaintenance" -Action $action -Trigger $trigger -Principal $principal',
    'Write-Output "Created password maintenance task"',
    
    '# Create a log file to confirm everything completed',
    'Set-Content -Path "C:\\AdminInfo\\setup-complete.txt" -Value "Setup completed at $(Get-Date)"',
    'Write-Output "UserData script execution completed at $(Get-Date)"',
    'Stop-Transcript',
    
    '# Reboot to complete installations',
    'shutdown -r -t 10',
    '</powershell>',
    
    // Disable EC2Launch's automatic password generation
    '<runAsLocalSystem>true</runAsLocalSystem>'
  );

  // Create the instance with G6e.xlarge and Windows Server 2022
  const instance = new ec2.Instance(scope, `EC2Instance-${id}`, {
    vpc,
    instanceType: ec2.InstanceType.of(ec2.InstanceClass.G6E, ec2.InstanceSize.XLARGE),
    machineImage: ec2.MachineImage.latestWindows(ec2.WindowsVersion.WINDOWS_SERVER_2022_ENGLISH_FULL_BASE),
    vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    securityGroup: sg,
    role: instanceRole,
    userData,
    blockDevices: [
      {
        deviceName: '/dev/sda1',
        volume: ec2.BlockDeviceVolume.ebs(100, {
          volumeType: ec2.EbsDeviceVolumeType.GP3,
          encrypted: true,
        }),
      },
    ],
  });
  instance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

  // Output the RDP connection command
  new cdk.CfnOutput(scope, `RDPConnectionCommand-${id}`, {
    value: `aws ssm start-session --target ${instance.instanceId} --document-name AWS-StartPortForwardingSession --parameters '{"portNumber":["3389"],"localPortNumber":["${localRdpPort}"]}'`,
    description: 'Command to start port forwarding for RDP connection',
  });

  // Output the RDP connection instruction
  new cdk.CfnOutput(scope, `RDPConnectionInstruction-${id}`, {
    value: `After running the above command, connect to localhost:${localRdpPort} via RDP client using the username "Administrator" and password "AdminPass123!"`,
    description: 'Instruction for RDP connection',
  });
  
  return instance;
}

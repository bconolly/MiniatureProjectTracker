import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecsPatterns from 'aws-cdk-lib/aws-ecs-patterns';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import { Construct } from 'constructs';

export interface MiniatureTrackerStackProps extends cdk.StackProps {
  environment: string;
}

export class MiniatureTrackerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MiniatureTrackerStackProps) {
    super(scope, id, props);

    const { environment } = props;

    // VPC for all resources
    const vpc = new ec2.Vpc(this, 'MiniatureTrackerVPC', {
      maxAzs: 2,
      natGateways: 1, // Cost optimization - use 1 NAT gateway
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
        {
          cidrMask: 24,
          name: 'Private',
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
        },
      ],
    });

    // S3 bucket for photo storage
    const photoBucket = new s3.Bucket(this, 'PhotoBucket', {
      bucketName: `miniature-tracker-photos-${environment}-${this.account}`,
      versioned: false,
      publicReadAccess: false,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: environment === 'prod' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      lifecycleRules: [
        {
          id: 'DeleteIncompleteMultipartUploads',
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
      ],
      cors: [
        {
          allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.POST, s3.HttpMethods.PUT, s3.HttpMethods.DELETE],
          allowedOrigins: ['*'], // Will be restricted by application logic
          allowedHeaders: ['*'],
          maxAge: 3000,
        },
      ],
    });

    // Persistent storage for the SQLite database.
    // The backend is SQLite-only, so the database file lives on an EFS volume
    // mounted into the (single) task at /data.
    const fileSystem = new efs.FileSystem(this, 'DatabaseFileSystem', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      encrypted: true,
      enableAutomaticBackups: true,
      removalPolicy: environment === 'prod' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
    });

    // ECS Cluster
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: `miniature-tracker-${environment}`,
      containerInsights: environment === 'prod',
    });

    // Task execution role
    const taskExecutionRole = new iam.Role(this, 'TaskExecutionRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy'),
      ],
    });

    // Task role with permissions for S3
    const taskRole = new iam.Role(this, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      inlinePolicies: {
        S3Access: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                's3:GetObject',
                's3:PutObject',
                's3:DeleteObject',
                's3:ListBucket',
              ],
              resources: [
                photoBucket.bucketArn,
                `${photoBucket.bucketArn}/*`,
              ],
            }),
          ],
        }),
      },
    });

    // CloudWatch log group
    const logGroup = new logs.LogGroup(this, 'ApplicationLogGroup', {
      logGroupName: `/ecs/miniature-tracker-${environment}`,
      retention: environment === 'prod' ? logs.RetentionDays.ONE_MONTH : logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Application Load Balanced Fargate Service
    const fargateService = new ecsPatterns.ApplicationLoadBalancedFargateService(this, 'FargateService', {
      cluster,
      serviceName: `miniature-tracker-${environment}`,
      cpu: environment === 'prod' ? 512 : 256,
      memoryLimitMiB: environment === 'prod' ? 1024 : 512,
      // SQLite allows a single writer: run exactly one task and never overlap
      // old and new tasks during a deployment.
      desiredCount: 1,
      minHealthyPercent: 0,
      maxHealthyPercent: 100,
      taskImageOptions: {
        image: ecs.ContainerImage.fromAsset('..', {
          file: 'Dockerfile',
          exclude: ['.git', 'target', '**/node_modules', 'infrastructure/cdk.out', 'infrastructure/node_modules'],
        }),
        containerPort: 3000,
        executionRole: taskExecutionRole,
        taskRole: taskRole,
        logDriver: ecs.LogDrivers.awsLogs({
          streamPrefix: 'miniature-tracker',
          logGroup: logGroup,
        }),
        environment: {
          PORT: '3000',
          STORAGE_TYPE: 's3',
          AWS_REGION: this.region,
          S3_BUCKET: photoBucket.bucketName,
          DATABASE_URL: 'sqlite:/data/miniature_tracker.db',
          RUST_LOG: environment === 'prod' ? 'info' : 'debug',
        },
      },
      publicLoadBalancer: true,
      listenerPort: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      healthCheckGracePeriod: cdk.Duration.seconds(60),
    });

    // Configure health check
    fargateService.targetGroup.configureHealthCheck({
      path: '/health',
      healthyHttpCodes: '200',
      interval: cdk.Duration.seconds(30),
      timeout: cdk.Duration.seconds(5),
      healthyThresholdCount: 2,
      unhealthyThresholdCount: 3,
    });

    // Mount the EFS volume at /data and allow the task to reach it
    const volumeName = 'database';
    fargateService.taskDefinition.addVolume({
      name: volumeName,
      efsVolumeConfiguration: { fileSystemId: fileSystem.fileSystemId },
    });
    fargateService.taskDefinition.defaultContainer?.addMountPoints({
      containerPath: '/data',
      sourceVolume: volumeName,
      readOnly: false,
    });
    fileSystem.connections.allowDefaultPortFrom(fargateService.service);

    // No auto scaling: SQLite supports only one writer, so the service stays at one task.

    // CloudFront distribution for global content delivery
    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      defaultBehavior: {
        origin: new origins.LoadBalancerV2Origin(fargateService.loadBalancer, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD_OPTIONS,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED, // API responses shouldn't be cached
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
      },
      additionalBehaviors: {
        '/static/*': {
          origin: new origins.LoadBalancerV2Origin(fargateService.loadBalancer, {
            protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
          }),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          compress: true,
        },
      },
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100, // Use only North America and Europe
      enabled: true,
      comment: `Miniature Tracker ${environment} Distribution`,
    });

    // Outputs
    new cdk.CfnOutput(this, 'LoadBalancerDNS', {
      value: fargateService.loadBalancer.loadBalancerDnsName,
      description: 'Load Balancer DNS Name',
    });

    new cdk.CfnOutput(this, 'CloudFrontURL', {
      value: `https://${distribution.distributionDomainName}`,
      description: 'CloudFront Distribution URL',
    });

    new cdk.CfnOutput(this, 'S3BucketName', {
      value: photoBucket.bucketName,
      description: 'S3 Bucket for Photos',
    });

    new cdk.CfnOutput(this, 'DatabaseFileSystemId', {
      value: fileSystem.fileSystemId,
      description: 'EFS file system holding the SQLite database (/data)',
    });
  }
}
